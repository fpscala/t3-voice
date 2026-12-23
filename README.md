# T3 Voice

Mac ilovasi: T3 Code'da ochiq turgan chat bilan ovozda gaplashish.

- Ilova: `~/Applications/T3 Voice.app`. Tugma yoki Control+Option+Space suhbatni boshlaydi va tugatadi.
- `app/main.swift`: oyna, mikrofon, ovoz chiqarish. `backend.mjs`: nutqni ajratish, STT (localhost:8178), T3'ga yuborish, ovozlash.
- Ochiq chat T3 bazasidan faqat o'qish rejimida aniqlanadi (`~/.t3/userdata/statev2.sqlite`). T3 yangilanib jadval o'zgarsa, shu joy buzilishi mumkin.
- Yig'ish: `app/build.sh`, keyin `ditto "app/build/T3 Voice.app" ~/Applications/"T3 Voice.app"`. Qayta yig'ilgach macOS mikrofon ruxsatini yana so'rashi mumkin.
- Sinov: `T3V_THREAD=<sinov chati> node backend-test.mjs savol.mp3`
- Log: `~/Library/Logs/T3Voice.log` (aytilgan gaplar matni ham yoziladi).

## Kerakli narsalar

- macOS, Xcode Command Line Tools (`swiftc`), Node (`.ts` importini qo'llaydigan versiya), `t3` CLI, `ffmpeg` (faqat sinov uchun).
- `localhost:8178` da OpenAI uslubidagi STT server (`/v1/audio/transcriptions`, model `tinyasr-uz`): [tinyasr](https://github.com/dkaraush/tinyasr). Bu repoga kirmaydi.
- `npm install`, keyin `app/build.sh`. Ilova shu papkadagi `backend.mjs` ni ishlatadi, papkani ko'chirsangiz qayta yig'ing.

## Uchinchi tomon

- `gec.ts`: pingdotgg/t3code PR #54080 dan (MIT).
- `models/silero_vad.onnx`: [Silero VAD](https://github.com/snakers4/silero-vad) (MIT).
- Ovoz Microsoft Edge Read Aloud xizmatidan olinadi: javob matni Microsoft serveriga yuboriladi.

## Litsenziya

Bepul va ochiq: MIT (`LICENSE`). Uchinchi tomon yozuvlari: `THIRD_PARTY_NOTICES`.
