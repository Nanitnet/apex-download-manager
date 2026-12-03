# Настольное приложение Apex

`npm ci` устанавливает зависимости. `npm run dev` запускает интерфейс с макетом загрузок, а `npm run tauri dev` запускает приложение с движком Rust.

## Выпуск обновления для Windows

1. Повышайте версию в `src-tauri/tauri.conf.json`, `src-tauri/Cargo.toml` и `src-tauri/Cargo.lock`. Обновите `RELEASE_NOTES.md` в корне репозитория.
2. Загрузите содержимое существующего закрытого ключа выпуска в переменную `TAURI_SIGNING_PRIVATE_KEY`. Соберите установщик командой `npm run tauri build -- --bundles nsis`. В каталоге `src-tauri/target/release/bundle/nsis` появятся установщик и файл подписи `.sig`.
3. Опубликуйте установщик и `latest.json` в [GitHub Releases форка](https://github.com/Nanitnet/apex-download-manager/releases). Используйте тег `ru-v<версия>` для выпусков форка. В `latest.json` укажите номер версии без префикса, ссылку на установщик в `platforms.windows-x86_64.url` и содержимое `.sig` в `platforms.windows-x86_64.signature`. Сделайте выпуск последним, чтобы приложение получило новый манифест.
