# 他者のソフトウェアとフォント

Capgrasで使用している、他者のソフトウェアとフォントの一覧です。<br>それぞれのライセンスに従って使用しています。<br>Capgras本体のライセンス（[Apache License 2.0](LICENSE)）は、これらには適用されません。

この文書は、リポジトリをご覧になる方に向けたものです。<br>配布用のZIPに含まれるものと、ZIP内のライセンス文の場所は、ZIPの一番上の階層にある`ライセンスと利用規約.txt`に記載しています。<br>厚生労働省の資料の出典や利用条件は、[NOTICE](NOTICE)をご覧ください。

## リポジトリに含まれるもの

| 名前 | バージョン | ライセンス | ライセンス文 |
|---|---|---|---|
| Inter<br>画面の英数字に使用しているフォント<br>`app/public/fonts/InterVariable.ttf` | 4.001 | SIL Open Font License 1.1 | `app/public/fonts/OFL-Inter.txt` |

## npmで取得するもの

リポジトリには含まれていませんが、配布用のZIPには含まれています。<br>バージョンは、`package-lock.json`で固定しています。<br>Capgrasが直接使用しているのはJSZipのみで、ほかはJSZipが使用しているライブラリです。

| 名前 | バージョン | ライセンス | ライセンス文 |
|---|---|---|---|
| JSZip<br>Wordファイル（docx）を扱うためのライブラリ | 3.10.1 | MIT<br>MITとGPLv3のどちらかを選べるため、MITを選択しています。 | `node_modules/jszip/LICENSE.markdown` |
| core-util-is | 1.0.3 | MIT | `node_modules/core-util-is/LICENSE` |
| immediate | 3.0.6 | MIT | `node_modules/immediate/LICENSE.txt` |
| inherits | 2.0.4 | ISC | `node_modules/inherits/LICENSE` |
| isarray | 1.0.0 | MIT | `node_modules/isarray/README.md`<br>ライセンス文は、README.mdの末尾に記載されています。 |
| lie | 3.3.0 | MIT | `node_modules/lie/license.md` |
| pako | 1.0.11 | MITおよびZlib | `node_modules/pako/LICENSE` |
| process-nextick-args | 2.0.1 | MIT | `node_modules/process-nextick-args/license.md` |
| readable-stream | 2.3.8 | MIT | `node_modules/readable-stream/LICENSE` |
| safe-buffer | 5.1.2 | MIT | `node_modules/safe-buffer/LICENSE` |
| setimmediate | 1.0.5 | MIT | `node_modules/setimmediate/LICENSE.txt` |
| string_decoder | 1.1.1 | MIT | `node_modules/string_decoder/LICENSE` |
| util-deprecate | 1.0.2 | MIT | `node_modules/util-deprecate/LICENSE` |

## nodejs.orgから取得するもの

リポジトリには含まれていませんが、配布用のZIPには含まれています。<br>取得したNode.jsは、`lib/distribution/distribution.js`に記載した公式のハッシュと照合しています。

| 名前 | バージョン | ライセンス | ライセンス文 |
|---|---|---|---|
| Node.js<br>Windows用・Mac用（Appleシリコン用・Intel用） | 24.24.0 | MITほか<br>npmやcorepackなど、Node.jsに付属するものを含みます。 | 取得した配布物の`LICENSE` |
