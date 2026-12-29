"""Local Uzbek voices (Gapiring Large v2) with Uzbek phonetic readings for English terms.
JSON lines: stdin {id,text,voice,file} or {cancel:id}; stdout {id} or {id,error}."""
import json, os, queue, re, sys, threading, wave
from pathlib import Path
import numpy as np
from gapiring import Gapiring
from gapiring.dictionary import Dictionary
from gapiring.frontend.textnorm import say_number
from gapiring.text_front import prepare_readings

HERE = Path(__file__).resolve().parent
CUSTOM_LEX = HERE / "tts-lexicon.tsv"
EN_UZ_LEX = HERE / "models" / "en_uz.tsv"

# Common Uzbek suffixes glued directly onto lowercase English dev words (e.g. commitni, branchda, drafti).
_UZ_SUFFIXES = (
    "i", "si", "da", "dan", "ga", "ka", "qa", "ni", "ning",
    "lar", "lari", "larni", "larda", "lardan", "larga", "dagi", "cha", "mi", "li", "lik",
)
_UZ_PROTECTED_WORDS = {"chunki"}
_CUSTOM_TERMS: set[str] = set()
_CUSTOM_TERMS_LOWER: set[str] = set()
_EN_WORDS_LOWER: set[str] = set()


def _load_lexicon() -> Dictionary | None:
    parts: list[str] = []
    if CUSTOM_LEX.exists():
        raw = CUSTOM_LEX.read_text(encoding="utf-8")
        parts.append(raw)
        # Also register glued Uzbek-suffix forms for single lowercase dev words in tts-lexicon.tsv.
        expanded: list[str] = []
        for line in raw.splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "\t" not in line:
                continue
            term, reading = line.split("\t", 1)
            _CUSTOM_TERMS.add(term)
            _CUSTOM_TERMS_LOWER.add(term.lower())
            if " " not in term and "-" not in term:
                _EN_WORDS_LOWER.add(term.lower())
            if " " in term or "-" in term or any(c.isupper() or c.isdigit() for c in term) or len(term) < 4:
                continue
            for suf in _UZ_SUFFIXES:
                glued = f"{term}{suf}"
                if glued in _UZ_PROTECTED_WORDS:
                    continue
                expanded.append(f"{glued}\t{reading}{suf}")
        if expanded:
            parts.append("\n".join(expanded))
    if EN_UZ_LEX.exists():
        en_raw = EN_UZ_LEX.read_text(encoding="utf-8")
        parts.append(en_raw)
        for line in en_raw.splitlines():
            if "\t" in line and not line.startswith("#"):
                w = line.split("\t", 1)[0].strip().lower()
                if len(w) >= 3 and w.isalpha():
                    _EN_WORDS_LOWER.add(w)
    return Dictionary.from_tsv("\n".join(parts)) if parts else None


# Fallback cleanup for any remaining acronyms, versions, numbers, and non-Uzbek letters/digraphs.
_EN_LETTERS = {
    "A": "ey", "B": "bi", "C": "si", "D": "di", "E": "i", "F": "ef", "G": "ji",
    "H": "eych", "I": "ay", "J": "jey", "K": "key", "L": "el", "M": "em", "N": "en",
    "O": "o", "P": "pi", "Q": "kyu", "R": "ar", "S": "es", "T": "ti", "U": "yu",
    "V": "vi", "W": "dablyu", "X": "eks", "Y": "vay", "Z": "zet",
}
_EN_DIGITS = {"0": "nol", "1": "bir", "2": "ikki", "3": "uch", "4": "to'rt", "5": "besh", "6": "olti", "7": "yetti", "8": "sakkiz", "9": "to'qqiz"}
_SUFFIX_APOSTROPHE_RE = re.compile(
    r"([A-Za-z0-9])[’´](da|dan|ga|ka|qa|ni|ning|dagi|lar|lari|larni|larda|lardan|larga|cha|mi|li|lik)(?![A-Za-z])"
)
_NUM_TA_RE = re.compile(r"(?<!\d)(\d+)\s+(ta)(?![A-Za-z])", re.IGNORECASE)
_MIXED_ACRONYM = re.compile(r"(?<![A-Za-z0-9'])([A-Z])2([A-Z])(?![A-Za-z0-9'])")
_VERSION_RE = re.compile(r"(?<![A-Za-z0-9'])([Vv])(\d+(?:\.\d+)*)(?![A-Za-z0-9'])")
_DOTTED_NUM_RE = re.compile(r"(?<!\d)(\d+\.\d+\.\d+(?:\.\d+)*)(?!\d)")
_DECIMAL_RE = re.compile(r"(?<!\d)(\d+)\.(\d+)(?!\d)")
_DATE_OR_HYPHEN_NUM = re.compile(r"(?<!\d)(\d{4,})[-–](\d{1,4})(?:[-–](\d{1,4}))?(?!\d)")
_DIM_RE = re.compile(r"(?<!\d)(\d+)[xX×](\d+)(?!\d)")
_LETTER_DIGIT_RE = re.compile(r"(?<![A-Za-z0-9'])([A-Za-z]+)(\d+)(?![A-Za-z0-9'])")
_CAMEL_WORD_RE = re.compile(r"\b[A-Za-z]*[a-z][A-Z][A-Za-z]*\b")
_KEBAB_WORD_RE = re.compile(r"\b[A-Za-z]{2,}(?:-[A-Za-z]{2,})+\b")
_HASH_NUM_RE = re.compile(r"#(\d+)")
_REMAINING_DIGITS_RE = re.compile(r"\d+")
_REMAINING_ACRONYM_RE = re.compile(r"(?<![A-Za-z'])([A-Z]{2,5})(?![A-Za-z'])")
_FALLBACK_RULES = (
    (re.compile(r"Ph"), "F"),
    (re.compile(r"ph"), "f"),
    (re.compile(r"W"), "V"),
    (re.compile(r"w"), "v"),
    (re.compile(r"C(?=[eiyEIY])"), "S"),
    (re.compile(r"c(?=[eiy])"), "s"),
    (re.compile(r"C(?![hH])"), "K"),
    (re.compile(r"c(?!h)"), "k"),
)
_NON_ALPHABET_RE = re.compile(r"[^A-Za-z' \-.,!?;:…]")


def _say_digits_safe(digits: str) -> str:
    if len(digits) > 12 or (len(digits) > 1 and digits.startswith("0")):
        return " ".join(_EN_DIGITS[c] for c in digits)
    try:
        return say_number(int(digits))
    except Exception:
        return " ".join(_EN_DIGITS[c] for c in digits)


def _split_camel(m: re.Match) -> str:
    word = m.group(0)
    if word in _CUSTOM_TERMS or word.lower() in _CUSTOM_TERMS_LOWER:
        return word
    return re.sub(r"([a-z])([A-Z])", r"\1 \2", word)


def _split_kebab(m: re.Match) -> str:
    word = m.group(0)
    if word in _CUSTOM_TERMS or word.lower() in _CUSTOM_TERMS_LOWER:
        return word
    parts = word.split("-")
    if any(p.lower() in _EN_WORDS_LOWER for p in parts):
        return " ".join(parts)
    return word


def _expand_letter_digit(m: re.Match) -> str:
    whole, letters, digits = m.group(0), m.group(1), m.group(2)
    if whole in _CUSTOM_TERMS or whole.lower() in _CUSTOM_TERMS_LOWER:
        return whole
    if letters.isupper() and len(letters) <= 3:
        prefix = " ".join(_EN_LETTERS[c] for c in letters)
        return f"{prefix} {digits}"
    if len(letters) == 1:
        return f"{_EN_LETTERS[letters.upper()]} {digits}"
    return f"{letters} {digits}"


def _expand_version(m: re.Match) -> str:
    whole = m.group(0)
    if whole in _CUSTOM_TERMS or whole.lower() in _CUSTOM_TERMS_LOWER:
        return whole
    parts = m.group(2).split(".")
    return "vi " + " nuqta ".join(parts)


def _preclean(text: str) -> str:
    text = text.lstrip(".,;:!?… \t\r\n")
    text = _SUFFIX_APOSTROPHE_RE.sub(r"\1\2", text)
    text = _HASH_NUM_RE.sub(r"\1", text)
    text = _MIXED_ACRONYM.sub(lambda m: f"{_EN_LETTERS[m.group(1)]} tu {_EN_LETTERS[m.group(2)]}", text)
    text = _VERSION_RE.sub(_expand_version, text)
    text = _DIM_RE.sub(r"\1 ga \2", text)
    text = _LETTER_DIGIT_RE.sub(_expand_letter_digit, text)
    text = _DOTTED_NUM_RE.sub(lambda m: " nuqta ".join(m.group(1).split(".")), text)
    text = _DECIMAL_RE.sub(r"\1 nuqta \2", text)
    text = _DATE_OR_HYPHEN_NUM.sub(lambda m: " ".join(g for g in m.groups() if g), text)
    text = _NUM_TA_RE.sub(lambda m: f"{_say_digits_safe(m.group(1))} {m.group(2)}", text)
    text = _KEBAB_WORD_RE.sub(_split_kebab, text)
    text = _CAMEL_WORD_RE.sub(_split_camel, text)
    return text


def prepare_spoken(text: str, lex: Dictionary | None) -> str:
    text = _preclean(text)
    spoken = prepare_readings(text, lex)
    spoken = _REMAINING_DIGITS_RE.sub(lambda m: _say_digits_safe(m.group(0)), spoken)
    spoken = _REMAINING_ACRONYM_RE.sub(
        lambda m: " ".join(_EN_LETTERS[c] for c in m.group(1))
        if (len(m.group(1)) <= 3 or not any(v in m.group(1) for v in "AEIOU")) else m.group(1).lower(),
        spoken,
    )
    for pat, repl in _FALLBACK_RULES:
        spoken = pat.sub(repl, spoken)
    spoken = _NON_ALPHABET_RE.sub(" ", spoken)
    spoken = re.sub(r"[:,;]\s*\.", ".", spoken)
    spoken = re.sub(r",\s*([.!?…])", r"\1", spoken)
    spoken = re.sub(r",\s*,+", ",", spoken)
    spoken = re.sub(r"\.{2}(?!\.)", ".", spoken)
    spoken = re.sub(r"\s{2,}", " ", spoken)
    return spoken.lstrip(".,;:!?… \t\r\n").strip()


jobs, cancelled = queue.Queue(), set()
lex_box: list[Dictionary | None] = [None]
lex_ready = threading.Event()


def _bg_lex():
    try:
        lex_box[0] = _load_lexicon()
    except Exception as e:
        print(f"lexicon warning: {e}", file=sys.stderr, flush=True)
    finally:
        lex_ready.set()


def read():
    for line in sys.stdin:
        m = json.loads(line)
        cancelled.add(m["cancel"]) if "cancel" in m else jobs.put(m)
    os._exit(0)


threading.Thread(target=_bg_lex, daemon=True).start()
threading.Thread(target=read, daemon=True).start()
tts = Gapiring("large", threads=4, normalize=None)
lex_ready.wait()
lexicon = lex_box[0]

def _max_expected_sec(spoken: str) -> float:
    return max(2.2, len(spoken) * 0.088 + 0.75)


def _synth_clean(spoken: str, voice: str, job_id: int) -> np.ndarray | None:
    limit = _max_expected_sec(spoken)
    best: np.ndarray | None = None
    for seed in (0, 1, 2):
        parts = []
        for c in tts.stream(spoken, voice=voice, seed=seed):
            if job_id in cancelled:
                return None
            parts.append(np.asarray(c, dtype=np.float32).reshape(-1))
        if not parts:
            continue
        arr = np.concatenate(parts)
        if best is None or len(arr) < len(best):
            best = arr
        if len(arr) / float(tts.sample_rate) <= limit:
            return arr
    return best


while True:
    job = jobs.get()
    out = {"id": job["id"]}
    try:
        arr = None
        if job["id"] not in cancelled:
            spoken = prepare_spoken(job["text"], lexicon)
            arr = _synth_clean(spoken, job["voice"], job["id"])
        if job["id"] in cancelled:
            cancelled.discard(job["id"])
            continue
        if arr is None or len(arr) == 0:
            raise ValueError("bo'sh ovoz")
        with wave.open(job["file"], "wb") as f:
            f.setnchannels(1); f.setsampwidth(2); f.setframerate(tts.sample_rate)
            f.writeframes((np.clip(arr, -1, 1) * 32767).astype("<i2").tobytes())
    except Exception as e:
        out["error"] = str(e)
    print(json.dumps(out), flush=True)
