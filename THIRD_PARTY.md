# 他者のソフトウェアとフォント

Capgrasが使う、他者が作ったソフトウェアとフォントの一覧です。<br>それぞれのライセンスに従って使っています。<br>Capgras本体のライセンス（[Apache License 2.0](LICENSE)）は、これらには及びません。

この文書はリポジトリ用です。<br>配布のZIPに入れるものと、ZIPの中のライセンス文の場所は、ZIPの一番上の`ライセンスと利用条件.txt`にあります。<br>厚生労働省の資料の扱いは、[NOTICE](NOTICE)にあります。

## リポジトリに入っているもの

| 名前 | バージョン | ライセンス | ライセンス文 |
|---|---|---|---|
| Inter<br>画面の英数字のフォント<br>`app/public/fonts/InterVariable.ttf` | 4.001 | SIL Open Font License 1.1 | `app/public/fonts/OFL-Inter.txt` |

## npmで取得するもの

リポジトリには入れず、配布のZIPに入れます。<br>バージョンは`package-lock.json`で決めています。<br>直接使うのはJSZipだけで、ほかはJSZipが使う部品です。

| 名前 | バージョン | ライセンス | ライセンス文 |
|---|---|---|---|
| JSZip<br>Wordのファイル（docx）を読み書きする部品 | 3.10.1 | MIT<br>MITとGPLv3の選択制のうち、MITを選んでいます。 | `node_modules/jszip/LICENSE.markdown` |
| core-util-is | 1.0.3 | MIT | `node_modules/core-util-is/LICENSE` |
| immediate | 3.0.6 | MIT | `node_modules/immediate/LICENSE.txt` |
| inherits | 2.0.4 | ISC | `node_modules/inherits/LICENSE` |
| isarray | 1.0.0 | MIT | `node_modules/isarray/README.md`<br>ライセンス文は末尾にあります。 |
| lie | 3.3.0 | MIT | `node_modules/lie/license.md` |
| pako | 1.0.11 | MITおよびZlib | `node_modules/pako/LICENSE` |
| process-nextick-args | 2.0.1 | MIT | `node_modules/process-nextick-args/license.md` |
| readable-stream | 2.3.8 | MIT | `node_modules/readable-stream/LICENSE` |
| safe-buffer | 5.1.2 | MIT | `node_modules/safe-buffer/LICENSE` |
| setimmediate | 1.0.5 | MIT | `node_modules/setimmediate/LICENSE.txt` |
| string_decoder | 1.1.1 | MIT | `node_modules/string_decoder/LICENSE` |
| util-deprecate | 1.0.2 | MIT | `node_modules/util-deprecate/LICENSE` |

## nodejs.orgから取得するもの

リポジトリには入れず、配布のZIPに入れます。<br>取得した配布物は、`lib/distribution/distribution.js`にある公式のハッシュと照らします。

| 名前 | バージョン | ライセンス | ライセンス文 |
|---|---|---|---|
| Node.js<br>Windows用・Mac用（Appleシリコン用・Intel用） | 24.24.0 | MITほか<br>npm・corepackなど、付属の部品を含みます。 | 取得した配布物の`LICENSE` |
