# T3 Voice

Mac ilovasi: T3 Code'da ochiq turgan chat bilan ovozda gaplashish.

- Ilova: `~/Applications/T3 Voice.app`. Tugma yoki Option+S suhbatni boshlaydi va tugatadi.
- Option+M faqat mikrofonni o'chiradi va yoqadi: javob o'qilishi davom etadi. AirPods oyoqchasini bir marta bosish ham shu ishni qiladi. macOS bu bosishni ilovaga bermaydi ("qo'ng'iroqni tugat" deb biladi), shuning uchun ilova uni tizim jurnalidan ushlaydi: administrator hisobi kerak.
- Option+P suhbatni to'xtatib turadi (mikrofon o'chadi, o'qish to'xtaydi) va davom ettiradi. Suhbat yoqilmagan bo'lsa, boshlaydi.
- Ovoz: oynada Ayol yoki Erkak tanlanadi, suhbat o'rtasida ham almashadi. Tanlov eslab qolinadi.
- `app/main.swift`: oyna, mikrofon, ovoz chiqarish. `backend.mjs`: nutqni ajratish, nutqni tanish, T3'ga yuborish, ovozlash.
- Ochiq chat T3 bazasidan faqat o'qish rejimida aniqlanadi (`~/.t3/userdata/statev2.sqlite`). T3 yangilanib jadval o'zgarsa, shu joy buzilishi mumkin.
- Yig'ish: `app/build.sh`, keyin `ditto "app/build/T3 Voice.app" ~/Applications/"T3 Voice.app"`. Qayta yig'ilgach macOS mikrofon ruxsatini yana so'rashi mumkin.
- Sinov: `T3V_THREAD=<sinov chati> node backend-test.mjs savol.mp3`
- Log: `~/Library/Logs/T3Voice.log` — matn odatda yozilmaydi. Diagnostika uchun jarayonga `T3V_LOG_TEXT=1` bering. Eski loglar o'chirilmaydi.

## Kerakli narsalar

- macOS, Xcode Command Line Tools (`swiftc`), Node (`.ts` importini qo'llaydigan versiya), `t3` CLI, `ffmpeg` (faqat sinov uchun).
- [Rust](https://rustup.rs) (`cargo`): nutqni tanish serveri uchun. `./stt-setup.sh` tinyasr kutubxonasi va o'zbekcha modelni yuklab oladi (35 MB atrofida), `stt-server/` ni yig'adi va `localhost:8178` da doimiy xizmat qilib ishga tushiradi (bir marta). Xizmatsiz, faqat yig'ish: `./stt-setup.sh --no-service`.
- Server faqat shu kompyuterdan so'rov qabul qiladi. Yangi tinyasr-stt matnni faqat serverda `T3V_LOG_TEXT=1` bo'lsa logga yozadi. Eski serverni ham qayta yig'ib ishga tushiring.
- [uv](https://docs.astral.sh/uv/): o'zbekcha ovoz uchun. `./tts-setup.sh` `.venv` yaratadi va modelni yuklab oladi (bir marta).
- Inglizcha atamalarni aniqroq tanish uchun (ixtiyoriy, faqat Apple Silicon): `./whisper-setup.sh` kattaroq modelni yuklab oladi (3,2 GB, tayyor holda 1,5 GB) va `stt-model/` ga qo'yadi. Suhbat paytida 2-2,5 GB xotira oladi. U bo'lmasa yoki yuklanib ulgurmasa, tinyasr ishlaydi. Atamalar ro'yxati `stt.py` dagi `TERMS` da.
- `npm install`, `./stt-setup.sh`, `./tts-setup.sh`, xohlasangiz `./whisper-setup.sh`, keyin `app/build.sh`. Ilova shu papkadagi `backend.mjs` ni ishlatadi, papkani ko'chirsangiz qayta yig'ing.

## Tezkor suhbat va sinov

- Swift → Node: NUL, 4 bayt big-endian hajm, PCM16LE. Eski JSON audio ham ishlaydi. Mute paytida PCM uzatilmaydi; boshlanib bo'lgan gap yakunlanadi.
- VAD 350–800 ms oralig'ida moslashadi, 60 soniyada gapni bo'ladi. Har 1,28 soniya nutqdan keyin oxirgi 8 soniya tinyasr orqali taxminiy matnga aylanadi (yangi tinyasr-stt serveri talab qilinadi, `T3V_PREVIEW=0` o'chiradi). Bu inkremental dekoder emas. Faqat yakuniy matn T3'ga ketadi.
- SQLite javobi gapma-gap o'qiladi; murakkab Markdown oxirigacha kutiladi. WebSocket `speak` avvalgidek yangi bo'lakni qabul qiladi. T3 kuzatuvi 5 daqiqada tugaydi, masofadagi topshiriq bekor qilinmaydi.
- `T3V_METRICS=1` VAD oxiri, STT, T3 birinchi javobi va TTS vaqtlarini ms da yozadi. Gapiring o'rnatilmasa Edge TTS matnni tashqi xizmatga yuboradi.
- `T3V_STT=whisper` MLX'ni yoqadi. `stt-dictionary.txt` ga har qatorga bittadan atama yozing; bu majburiy almashtirish emas. macOS xotira bosimida tinyasr ishlatiladi va kutayotgan modellar bo'shatiladi.
- `node --test voice.test.mjs` — modelsiz. `node voice-smoke.mjs sample.wav` — lokal Whisper va Gapiring, sun'iy T3 bazasi, kamida 2 soniya uzluksiz nutq. `T3V_TEST_WAV=sample.wav node --test capture.test.mjs` — tez mute va xabarlar ketma-ketligi.
- MLX taqqoslash (16 kHz mono PCM16 WAV; har model alohida jarayonda, uchta qizigan sinov medianasi):

```sh
for b in 8 4; do .venv/bin/python whisper-quantize.py stt-model stt-model-q$b "$b"; done
for m in stt-model stt-model-q8 stt-model-q4; do
  T3V_MODEL="$m" .venv/bin/python whisper-bench.py sample.wav
done
```

FP16 standart. Masalan, `T3V_STT=whisper T3V_MODEL=stt-model-q4` bilan 4 bitni tanlang. Tezlik va aniqlikni o'z namunalaringizda tekshiring.

## Uchinchi tomon

- `gec.ts`: pingdotgg/t3code PR #54080 dan (MIT).
- `models/silero_vad.onnx`: [Silero VAD](https://github.com/snakers4/silero-vad) (MIT).
- Nutqni tanish: [tinyasr](https://github.com/dkaraush/tinyasr) (GPL-3.0-or-later). Kutubxona va model o'rnatishda yuklanadi, repoga kirmaydi.
- Aniqroq nutqni tanish: [whisper-turbo-uzbek-cs](https://huggingface.co/OrifjonKenjayev/whisper-turbo-uzbek-cs), muallifi OrifjonKenjayev (Apache-2.0), [mlx-whisper](https://github.com/ml-explore/mlx-examples) (MIT) orqali ishlaydi. Model repoga kirmaydi.
- Ovoz: [Gapiring v2](https://huggingface.co/islomov/gapi-uz-gapiring-v2), muallifi islomov (CC BY 4.0). Kompyuterning o'zida ishlaydi, model repoga kirmaydi.
- `.venv` bo'lmasa, zaxira sifatida Microsoft Edge Read Aloud ishlatiladi: unda javob matni Microsoft serveriga yuboriladi.

## Litsenziya

Bepul va ochiq: MIT (`LICENSE`), faqat `stt-server/` papkasi GPL-3.0-or-later (`stt-server/LICENSE`), chunki u tinyasr kutubxonasiga ulanadi. Server alohida dastur, ilova unga HTTP orqali murojaat qiladi. Uchinchi tomon yozuvlari: `THIRD_PARTY_NOTICES`.
