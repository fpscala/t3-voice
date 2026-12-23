# T3 Voice

Mac ilovasi: T3 Code'da ochiq turgan chat bilan ovozda gaplashish.

- Ilova: `~/Applications/T3 Voice.app`. Tugma yoki Control+Option+Space suhbatni boshlaydi va tugatadi.
- Control+Option+M faqat mikrofonni o'chiradi va yoqadi: javob o'qilishi davom etadi.
- Control+Option+P suhbatni to'xtatib turadi (mikrofon o'chadi, o'qish to'xtaydi) va davom ettiradi. Suhbat yoqilmagan bo'lsa, boshlaydi.
- Ovoz: oynada Ayol yoki Erkak tanlanadi, suhbat o'rtasida ham almashadi. Tanlov eslab qolinadi.
- `app/main.swift`: oyna, mikrofon, ovoz chiqarish. `backend.mjs`: nutqni ajratish, STT (localhost:8178), T3'ga yuborish, ovozlash.
- Ochiq chat T3 bazasidan faqat o'qish rejimida aniqlanadi (`~/.t3/userdata/statev2.sqlite`). T3 yangilanib jadval o'zgarsa, shu joy buzilishi mumkin.
- Yig'ish: `app/build.sh`, keyin `ditto "app/build/T3 Voice.app" ~/Applications/"T3 Voice.app"`. Qayta yig'ilgach macOS mikrofon ruxsatini yana so'rashi mumkin.
- Sinov: `T3V_THREAD=<sinov chati> node backend-test.mjs savol.mp3`
- Log: `~/Library/Logs/T3Voice.log` (aytilgan gaplar matni ham yoziladi).

## Kerakli narsalar

- macOS, Xcode Command Line Tools (`swiftc`), Node (`.ts` importini qo'llaydigan versiya), `t3` CLI, `ffmpeg` (faqat sinov uchun).
- `localhost:8178` da OpenAI uslubidagi STT server (`/v1/audio/transcriptions`, model `tinyasr-uz`): [tinyasr](https://github.com/dkaraush/tinyasr). Bu repoga kirmaydi.
- [uv](https://docs.astral.sh/uv/): o'zbekcha ovoz uchun. `./tts-setup.sh` `.venv` yaratadi va modelni yuklab oladi (bir marta).
- `npm install`, `./tts-setup.sh`, keyin `app/build.sh`. Ilova shu papkadagi `backend.mjs` ni ishlatadi, papkani ko'chirsangiz qayta yig'ing.

## Uchinchi tomon

- `gec.ts`: pingdotgg/t3code PR #54080 dan (MIT).
- `models/silero_vad.onnx`: [Silero VAD](https://github.com/snakers4/silero-vad) (MIT).
- Ovoz: [Gapiring v2](https://huggingface.co/islomov/gapi-uz-gapiring-v2), muallifi islomov (CC BY 4.0). Kompyuterning o'zida ishlaydi, model repoga kirmaydi.
- `.venv` bo'lmasa, zaxira sifatida Microsoft Edge Read Aloud ishlatiladi: unda javob matni Microsoft serveriga yuboriladi.

## Litsenziya

Bepul va ochiq: MIT (`LICENSE`). Uchinchi tomon yozuvlari: `THIRD_PARTY_NOTICES`.
