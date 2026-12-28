// SPDX-License-Identifier: GPL-3.0-or-later
//! tinyasr-stt: a local, offline OpenAI-compatible speech-to-text endpoint backed by tinyasr (Uzbek).
//!
//! Speaks the small subset of the OpenAI Audio Transcriptions API that Freefall's `whisper-local`
//! speech-to-text uses ("Voice stays on this Mac"):
//!
//!   POST /v1/audio/transcriptions   multipart/form-data: file=<wav 16 kHz mono>, model=?, language=?, response_format=json
//!                                   -> {"text": "..."}
//!   GET  /v1/models                 -> {"object":"list","data":[{"id":"tinyasr-uz",...}]}
//!   GET  /                          -> {"ok":true,...}
//!
//! Always transcribes in `--lang` (default uz-Latn) and converts the model's Turkish-style Uzbek letters
//! (Ö ş ç ğ) to standard Uzbek Latin (Oʻ sh ch gʻ) unless `--raw` is given. Listens on 127.0.0.1 only.
//!
//! Usage: tinyasr-stt [--port 8178] [--models <dir>] [--lang uz-Latn] [--beam 4] [--threads 4] [--raw]

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::Arc;
use std::time::Instant;

use tinyasr::{Files, Models, Transcription, Word};

const MAX_BODY: usize = 64 << 20; // 64 MiB (16 kHz s16 = 32 KB/s; ~10 min max)

struct Opt {
    port: u16,
    models: String,
    lang: String,
    beam: usize,
    threads: usize,
    raw: bool,
}

fn parse_args() -> Opt {
    let mut o = Opt { port: 8178, models: "models".into(), lang: "uz-Latn".into(), beam: 4, threads: 4, raw: false };
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        let mut val = |name: &str| -> String {
            i += 1;
            args.get(i).cloned().unwrap_or_else(|| panic!("{name}: value expected"))
        };
        match a {
            "--port" => o.port = val("--port").parse().expect("bad --port"),
            "--models" => o.models = val("--models"),
            "--lang" => o.lang = val("--lang"),
            "--beam" => o.beam = val("--beam").parse().unwrap_or_else(|_| panic!("bad --beam")),
            "--threads" => o.threads = val("--threads").parse().unwrap_or_else(|_| panic!("bad --threads")),
            "--raw" => o.raw = true,
            "-h" | "--help" => {
                println!("usage: tinyasr-stt [--port 8178] [--models <dir>] [--lang uz-Latn] [--beam 4] [--threads 4] [--raw]");
                std::process::exit(0);
            }
            other => {
                eprintln!("unknown argument {other}");
                std::process::exit(2);
            }
        }
        i += 1;
    }
    o
}

// ------------------------------------------------------------------------------------------------ text

/// The model writes Uzbek Latin with Turkish-style letters (Ö, ş, ç, ğ); the planner reads standard Uzbek Latin.
fn standard_uzbek(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 8);
    for ch in s.chars() {
        match ch {
            'Ö' => out.push_str("Oʻ"),
            'ö' => out.push_str("oʻ"),
            'Ş' => out.push_str("Sh"),
            'ş' => out.push_str("sh"),
            'Ç' => out.push_str("Ch"),
            'ç' => out.push_str("ch"),
            'Ğ' => out.push_str("Gʻ"),
            'ğ' => out.push_str("gʻ"),
            c => out.push(c),
        }
    }
    out
}

fn join_words(ws: &[Word], raw: bool) -> String {
    let mut s = String::new();
    for w in ws {
        let t = if raw { w.text.clone() } else { standard_uzbek(&w.text) };
        if t == "\n" || t == "\n\n" {
            while s.ends_with(' ') {
                s.pop();
            }
            if !s.is_empty() && !s.ends_with('\n') {
                s.push('\n');
            }
            if t == "\n\n" {
                s.push('\n');
            }
            continue;
        }
        if !s.is_empty() && !s.ends_with('\n') && !w.join {
            s.push(' ');
        }
        s.push_str(&t);
    }
    s.trim().to_string()
}

fn json_escape(s: &str) -> String {
    let mut o = String::with_capacity(s.len() + 8);
    for c in s.chars() {
        match c {
            '"' => o.push_str("\\\""),
            '\\' => o.push_str("\\\\"),
            '\n' => o.push_str("\\n"),
            '\r' => o.push_str("\\r"),
            '\t' => o.push_str("\\t"),
            c if (c as u32) < 0x20 => o.push_str(&format!("\\u{:04x}", c as u32)),
            c => o.push(c),
        }
    }
    o
}

// ------------------------------------------------------------------------------------------------ wav

/// WAV -> mono f32 at 16 kHz. Supports PCM 8/16/24/32-bit and float 32/64; mono or multi-channel (averaged).
/// Other sample rates are not resampled (Freefall already sends 16 kHz).
fn load_wav(b: &[u8]) -> Result<Vec<f32>, String> {
    if b.len() < 12 || &b[0..4] != b"RIFF" || &b[8..12] != b"WAVE" {
        return Err("not a RIFF/WAVE file".into());
    }
    let (mut fmt, mut ch, mut sr, mut bits) = (0u16, 0u16, 0u32, 0u16);
    let mut data: Option<&[u8]> = None;
    let mut p = 12usize;
    while p + 8 <= b.len() {
        let id = &b[p..p + 4];
        let sz = u32::from_le_bytes(b[p + 4..p + 8].try_into().unwrap()) as usize;
        let end = (p + 8 + sz).min(b.len());
        let body = &b[p + 8..end];
        if id == b"fmt " && body.len() >= 16 {
            fmt = u16::from_le_bytes([body[0], body[1]]);
            ch = u16::from_le_bytes([body[2], body[3]]);
            sr = u32::from_le_bytes([body[4], body[5], body[6], body[7]]);
            bits = u16::from_le_bytes([body[14], body[15]]);
            if fmt == 0xFFFE && body.len() >= 26 {
                fmt = u16::from_le_bytes([body[24], body[25]]);
            }
        } else if id == b"data" {
            data = Some(body);
        }
        p = p + 8 + sz + (sz & 1);
    }
    let data = data.ok_or("WAV: no data chunk")?;
    if ch == 0 {
        return Err("WAV: bad channel count".into());
    }
    if sr != 16000 {
        return Err(format!("WAV: sample rate {sr} Hz, need 16000 Hz"));
    }
    let chn = ch as usize;
    let mut out: Vec<f32> = Vec::new();
    match (fmt, bits) {
        (1, 8) => {
            for f in data.chunks_exact(chn) {
                out.push((f.iter().map(|&v| (v as f32 - 128.0) / 128.0).sum::<f32>()) / chn as f32);
            }
        }
        (1, 16) => {
            for f in data.chunks_exact(2 * chn) {
                let s: f32 = f.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]]) as f32 / 32768.0).sum();
                out.push(s / chn as f32);
            }
        }
        (1, 24) => {
            for f in data.chunks_exact(3 * chn) {
                let s: f32 = f
                    .chunks_exact(3)
                    .map(|c| {
                        let v = (c[0] as i32) | ((c[1] as i32) << 8) | ((c[2] as i32) << 16);
                        ((v << 8) >> 8) as f32 / 8_388_608.0
                    })
                    .sum();
                out.push(s / chn as f32);
            }
        }
        (1, 32) => {
            for f in data.chunks_exact(4 * chn) {
                let s: f32 = f.chunks_exact(4).map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]]) as f32 / 2_147_483_648.0).sum();
                out.push(s / chn as f32);
            }
        }
        (3, 32) => {
            for f in data.chunks_exact(4 * chn) {
                let s: f32 = f.chunks_exact(4).map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]])).sum();
                out.push(s / chn as f32);
            }
        }
        (3, 64) => {
            for f in data.chunks_exact(8 * chn) {
                let s: f32 = f.chunks_exact(8).map(|c| f64::from_le_bytes(c.try_into().unwrap()) as f32).sum();
                out.push(s / chn as f32);
            }
        }
        _ => return Err(format!("WAV: unsupported format {fmt} / {bits}-bit (PCM or float32 expected)")),
    }
    Ok(out)
}

// ------------------------------------------------------------------------------------------------ multipart

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from >= hay.len() || hay.len() - from < needle.len() {
        return None;
    }
    hay[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

/// The bytes of the part whose Content-Disposition name is `want`.
fn multipart_part<'a>(body: &'a [u8], boundary: &str, want: &str) -> Option<&'a [u8]> {
    let delim = format!("--{boundary}");
    let d = delim.as_bytes();
    let mut p = find(body, d, 0)? + d.len();
    loop {
        // after a delimiter: "--" ends, "\r\n" starts the next part
        if body.get(p..p + 2) == Some(b"--") {
            return None;
        }
        if body.get(p..p + 2) == Some(b"\r\n") {
            p += 2;
        }
        let head_end = find(body, b"\r\n\r\n", p)?;
        let head = &body[p..head_end];
        let data_start = head_end + 4;
        let next = find(body, b"\r\n--", data_start)?;
        let data = &body[data_start..next];
        let head_s = String::from_utf8_lossy(head);
        let named = head_s.lines().any(|l| {
            let l = l.to_ascii_lowercase();
            l.starts_with("content-disposition:") && (l.contains(&format!("name=\"{want}\"")) || l.contains(&format!("name={want}")))
        });
        if named {
            return Some(data);
        }
        p = next + 2; // at "--boundary"
        p += d.len();
    }
}

fn boundary_of(content_type: &str) -> Option<String> {
    for part in content_type.split(';') {
        let part = part.trim();
        if let Some(b) = part.strip_prefix("boundary=") {
            return Some(b.trim_matches('"').to_string());
        }
    }
    None
}

// ------------------------------------------------------------------------------------------------ http

fn main() {
    let o = parse_args();
    let asr = std::fs::read(format!("{}/uz.tzf", o.models)).unwrap_or_else(|e| panic!("{}/uz.tzf: {e} (gunzip models/uz.tzf.gz)", o.models));
    let vad = std::fs::read(format!("{}/silero_vad.onnx", o.models)).unwrap_or_else(|e| panic!("{}/silero_vad.onnx: {e}", o.models));
    let mut models = Models::load(Files { asr: &asr, vad: &vad }).expect("models");
    if o.threads > 1 {
        models.set_threads(o.threads);
    }
    let models = Arc::new(models);
    let lang = Arc::new(o.lang.clone());
    let addr = format!("127.0.0.1:{}", o.port);
    let listener = TcpListener::bind(&addr).unwrap_or_else(|e| panic!("bind {addr}: {e}"));
    eprintln!("tinyasr-stt: listening on http://{addr}/v1 (POST /v1/audio/transcriptions) | lang={} beam={} threads={} raw={} | model langs={:?}", o.lang, o.beam, o.threads, o.raw, models.langs());

    let raw = o.raw;
    let beam = o.beam;
    for conn in listener.incoming() {
        let Ok(mut stream) = conn else { continue };
        let models = models.clone();
        let lang = lang.clone();
        std::thread::spawn(move || {
            let t = Instant::now();
            match handle(&mut stream, &models, &lang, beam, raw) {
                Ok((status, path, note)) => eprintln!("tinyasr-stt: {status} {path} {note} ({:.0} ms)", t.elapsed().as_secs_f32() * 1000.0),
                Err(e) => {
                    let body = format!("{{\"error\":{{\"message\":\"{}\",\"type\":\"invalid_request_error\"}}}}", json_escape(&e));
                    let _ = respond(&mut stream, 400, &body);
                    eprintln!("tinyasr-stt: 400 {} ({:.0} ms)", e, t.elapsed().as_secs_f32() * 1000.0);
                }
            }
        });
    }
}

fn respond(stream: &mut TcpStream, status: u16, body: &str) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        413 => "Payload Too Large",
        _ => "Error",
    };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes())?;
    stream.write_all(body.as_bytes())?;
    stream.flush()
}

fn handle(stream: &mut TcpStream, models: &Models, lang: &str, beam: usize, raw: bool) -> Result<(u16, String, String), String> {
    // ---- read the request head and body
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 8192];
    let head_end;
    loop {
        let n = stream.read(&mut tmp).map_err(|e| format!("read: {e}"))?;
        if n == 0 {
            return Err("connection closed".into());
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(p) = find(&buf, b"\r\n\r\n", 0) {
            head_end = p;
            break;
        }
        if buf.len() > 65536 {
            return Err("headers too large".into());
        }
    }
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut lines = head.split("\r\n");
    let req_line = lines.next().unwrap_or("");
    let mut it = req_line.split_whitespace();
    let method = it.next().unwrap_or("").to_string();
    let path = it.next().unwrap_or("/").split('?').next().unwrap_or("/").to_string();
    let mut content_length = 0usize;
    let mut content_type = String::new();
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            let v = v.trim();
            if k == "content-length" {
                content_length = v.parse().unwrap_or(0);
            } else if k == "content-type" {
                content_type = v.to_string();
            }
        }
    }
    if content_length > MAX_BODY {
        let _ = respond(stream, 413, "{\"error\":{\"message\":\"body too large\"}}");
        return Ok((413, path, "body too large".into()));
    }
    let mut body: Vec<u8> = buf[head_end + 4..].to_vec();
    while body.len() < content_length {
        let n = stream.read(&mut tmp).map_err(|e| format!("read: {e}"))?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_length);

    // ---- routes
    if method == "GET" && (path == "/v1/models" || path == "/models") {
        let b = "{\"object\":\"list\",\"data\":[{\"id\":\"tinyasr-uz\",\"object\":\"model\",\"owned_by\":\"tinyasr\"}]}";
        respond(stream, 200, b).map_err(|e| e.to_string())?;
        return Ok((200, path, "models".into()));
    }
    if method == "GET" && (path == "/" || path == "/health") {
        let b = format!("{{\"ok\":true,\"service\":\"tinyasr-stt\",\"preview\":true,\"lang\":\"{}\"}}", json_escape(lang));
        respond(stream, 200, &b).map_err(|e| e.to_string())?;
        return Ok((200, path, "health".into()));
    }
    if method != "POST" || (path != "/v1/audio/transcriptions" && path != "/audio/transcriptions") {
        let b = "{\"error\":{\"message\":\"not found: use POST /v1/audio/transcriptions\"}}";
        respond(stream, 404, b).map_err(|e| e.to_string())?;
        return Ok((404, path, String::new()));
    }
    let boundary = boundary_of(&content_type).ok_or("multipart/form-data with boundary expected")?;
    let wav = multipart_part(&body, &boundary, "file").ok_or("multipart part named \"file\" expected")?;
    let audio = load_wav(wav)?;
    if audio.is_empty() {
        return Err("empty audio".into());
    }
    let dur = audio.len() as f32 / 16000.0;
    let t0 = Instant::now();
    let mut tr = Transcription::new(models, &audio, &[lang], beam);
    let mut words: Vec<Word> = Vec::new();
    while let Some(p) = tr.next() {
        words.extend(p);
    }
    let text = join_words(&words, raw);
    let el = t0.elapsed().as_secs_f32();
    let json = format!("{{\"text\":\"{}\"}}", json_escape(&text));
    respond(stream, 200, &json).map_err(|e| e.to_string())?;
    let mut note = format!("{dur:.2}s audio -> {el:.3}s ({:.1}x)", dur / el.max(1e-6));
    if std::env::var("T3V_LOG_TEXT").as_deref() == Ok("1") {
        note.push_str(&format!(" {text:?}"));
    }
    Ok((200, path, note))
}
