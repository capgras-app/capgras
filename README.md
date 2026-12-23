# Capgras（指定医ケースレポートの点検・添削）

精神保健指定医の新規申請に必要なケースレポート（様式3-1のWordファイル）を、点検・添削するアプリです。<br>厚生労働省の公開資料をもとにした基準に沿って、修正が望ましい箇所を**Wordのコメント**で示します。<br>お使いのPC上で動作します。

> **ご利用の前に必ずお読みください**
>
> **保証しないこと**
>
> - レポートを代わりに書くアプリではありません。<br>指摘をもとにした修正は、ご自身で行ってください。<br>AIの指摘に文例が付いている場合も、そのまま写さず、ご自身の症例に合わせて書いてください。
> - 審査に合格することを保証するものではありません。<br>指摘に漏れや誤りがある場合もあります。見直しの参考としてお使いください。<br>修正するかどうか、提出してよいかどうかは、ご自身で判断してください。
> - 厚生労働省やOpenAI、審査に関わる機関が作成・公認したものではありません。<br>診療に使うためのアプリでもありません。
> - 評価基準は、下の「[基準の版](#基準の版)」に記載した時点のものです。<br>様式や要領が改定された場合は、改定前の基準のまま点検・添削することがあります。
>
> **AI添削で送信する情報**
>
> - AI添削では、レポートの表紙、関係法規欄、本文をOpenAIに送信します。<br>送信前に、患者のイニシャルや生年月日、性別、日付、表紙の医療機関名、指導医の氏名などを自動でマスキングしますが、マスキングは完全ではありません。<br>送信する情報と送信先の詳細は、[PRIVACY.md](PRIVACY.md)をご覧ください。
> - 診療期間中に13歳未満だった患者の症例では、AI添削を利用できません。<br>Sign in with ChatGPTの利用規約で禁止されている、13歳未満の子どもの個人情報の送信に当たる可能性があるためです。
>
> **AI添削の前にご確認いただきたいこと**
>
> - ChatGPTの設定にある「データコントロール」で、「モデル改善に協力する」がオフになっているか
> - レポートを外部に送信してよいか<br>マスキングした内容でも、所属施設の規程により送信できない場合があります。
> - 個人を特定できる情報が残っていないか<br>AIに送信する前の画面で確認できます。
> - 申請に関する規定で、AIの利用が制限されていないか
>
> 利用規約は、[ライセンスと利用規約.txt](ライセンスと利用規約.txt)に記載しています。ご利用の前にお読みください。

## 何をするか

| 機能 | 内容 | 外部への送信 |
|---|---|---|
| 記載チェック | 一定の規則に基づいて判定できる項目を、アプリが自動で点検します。<br>例：表紙や関係法規欄の記載、日付、文字数、表紙と本文の入院形態の違い | なし |
| AI添削 | 内容を読んで判断する必要がある部分を、AIが添削します。指摘ごとに、根拠となる基準と改善案が表示されます。<br>例：診断の根拠、治療経過、法令の要件の書き方 | あり<br>マスキング済みのレポートを、ご自身のChatGPTアカウントからOpenAIへ送信します。 |
| Wordに保存 | AI添削の後、指摘をコメントとして付けたWordファイル（`〜_添削済.docx`）を保存します。<br>元のファイルは変更されません。 | なし |
| 要件の確認 | 症例の組み合わせが申請要件を満たしているか、様式1-1・様式3-2の記載にレポートとの違いがないかを確認します。<br>5症例分のケースレポートと様式1-1・様式3-2のWordファイルは、1つだけでも読み込めます。 | なし |
| 評価基準の画面 | 点検や添削のもとになる基準と、その出典（厚生労働省の資料の抜粋）を閲覧できます。 | なし |
| 追加ルール | 独自の基準を1件ずつ追加できます。<br>追加した基準も、AI添削に使われます。 | AI添削のときのみ<br>ほかの基準と一緒に送信します。 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screenshots/app-dark.webp">
  <img src="screenshots/app-light.webp" alt="記載チェックとAI添削が完了したCapgrasの画面。記載チェックの指摘4件、AIによる指摘2件、本文の文字数">
</picture>

画面例の症例は、すべて架空のものです。

## 必要なもの

- **Windows 11**、または**macOS 15以降**（Appleシリコン・Intel）
- **令和7年2月版**の様式3-1で作成したケースレポート<br>令和6年4月版には対応していません。読み込むと、その旨が表示されます。<br>様式1-1と様式3-2には版の表記がないため、版の判別は行いません。
- Microsoft Word<br>保存した`〜_添削済.docx`を開くために必要です。
- ChatGPTの**有料プラン**（Plusなど）のアカウント<br>AI添削を使う場合のみ必要です。無料プランは、OpenAIの規定により利用できません。<br>画面の「Continue with ChatGPT」を押し、ブラウザーでログインしてください。添削には、ご自身のプランの利用枠を使います。<br>Capgrasが料金を請求することはありません。

Node.jsなど、動作に必要なものはCapgrasに含まれています。

## インストールと使い方

Windows版は[Microsoft Store](https://apps.microsoft.com/detail/9NBZ52JR04VT?hl=ja-JP&gl=JP)から、Mac版は[ダウンロードのページ](https://capgras-app.com/)から入手できます。<br>Microsoft Store版をインストールできない場合は、[ZIP版](https://capgras-app.com/zip.html)をお使いください。<br>詳しい手順や、うまくいかないときの対処法は、[はじめかた](https://capgras-app.com/install.html)のページをご覧ください。

| | 配布用のZIP | 使い方 |
|---|---|---|
| Windows（ZIP版） | `Capgras-<バージョン>.zip` | [使い方.txt](使い方.txt) |
| Mac | `Capgras-<バージョン>-mac.zip` | [使い方_Mac.txt](使い方_Mac.txt)<br>ZIPの中では`使い方.txt`という名前です。 |

**正規の配布元は、Microsoft Store、このリポジトリ、上記のダウンロードのページのみです。**<br>ほかの場所で配布されている同名のファイルは、改変されているおそれがあります。

## 基準の版

点検・添削の基準は、次の厚生労働省の資料（2026-12-11に掲載を確認した版）をもとに作成しています。<br>資料の出典や抜粋の取り扱いは、[NOTICE](NOTICE)をご覧ください。

- 様式3-1 ケースレポート（令和7年2月版）
- ケースレポート及び口頭試問の評価基準（第3回改訂：令和7年1月31日）
- 精神保健指定医申請時のケースレポート記述上の配慮について（最終改正：令和7年1月31日）
- 申請者用チェックリスト（令和7年6月12日）
- 精神保健指定医の新規申請等に係る事務取扱要領と別紙1（最終の一部改正：令和7年1月31日）
- 昭和63年厚生省告示第130号（最終改正：令和5年3月30日）

## 推奨基準と追加ルール

厚生労働省の資料をもとにした基準のほかに、次の2つの基準を使います。<br>どちらも「評価基準」の画面で閲覧できます。

- **推奨基準**：作成者が添削の際に使っている基準です。<br>公的な基準でも、特定の医療機関の取り決めでもありません。表記など、作成者の好みによるものも含まれます。
- **追加ルール**：利用者が1件ずつ追加できる独自の基準です。<br>追加した基準は、編集や削除もできます。

推奨基準による指摘がご自身のレポートに合わない場合は、次のどちらかの方法で外せます。

- 1件だけ外す：指摘にマウスカーソルを合わせて、「スキップ」を押します。<br>スキップした指摘は、Wordのコメントに含まれません。
- AI添削で使わない：「評価基準」の画面で、推奨基準の「AI添削で使用する」をオフにします。<br>追加ルールは、引き続きAI添削に使われます。

## ほかの文書

| 知りたいこと | 文書 |
|---|---|
| 送信する情報・送信先 | [PRIVACY.md](PRIVACY.md) |
| 利用規約 | [ライセンスと利用規約.txt](ライセンスと利用規約.txt) |
| バージョンごとの変更 | [CHANGELOG.md](CHANGELOG.md) |
| セキュリティに関わる問題の連絡先 | [SECURITY.md](SECURITY.md) |
| ライセンス・資料の出典・他者のソフトウェア | 下の「[ライセンスと名前](#ライセンスと名前)」 |

## ライセンスと名前

- Capgras本体は、[Apache License 2.0](LICENSE)のもとで提供しています。<br>厚生労働省の資料から転載した文章や図、様式3-1の原本、厚生労働省のオープンデータをもとに作成した医療機関名の一覧には、このライセンスは適用されません。これらの利用には、厚生労働省の利用規約が適用されます。<br>詳細は、[NOTICE](NOTICE)をご覧ください。
- 他者のソフトウェアの一覧は、[THIRD_PARTY.md](THIRD_PARTY.md)にあります。
- このライセンスは、Capgrasの名前とロゴの使用を許諾するものではありません。<br>改変したものを配布する場合は、正規版と誤解されないよう、**改変版であることを明記し、別の名前を使用してください**。
- Capgrasは無料で利用できますが、正常に動作することや、指摘が正確であることを保証するものではありません。<br>Capgrasを使用したこと、または使用できなかったことにより生じた損害について、作成者は、故意または重大な過失がある場合を除き、責任を負いません。

## 作成者への連絡

個人で開発しているアプリのため、返信や対応をお約束することはできません。

- **患者情報や実際のレポートは、どの窓口にも送らないでください。**
- セキュリティに関わる問題（脆弱性や情報の漏えい）を見つけた場合は、[SECURITY.md](SECURITY.md)に記載の窓口へご連絡ください。
- 変更の提案（Pull Request）とIssueは受け付けていません。<br>ライセンスの範囲内であれば、自由に複製、改変、配布できます。<br>改変したものを配布する場合は、上記の「[ライセンスと名前](#ライセンスと名前)」のとおり、別の名前を使用してください。

## ソースコードについて

このリポジトリでは、配布用のZIPに含まれるアプリのソースコードを公開しています。<br>ビルドは不要で、フレームワークも使用していません。<br>Node.js 24の標準機能以外に直接使用しているライブラリは、Wordファイルを扱うためのJSZipのみです。<br>JSZipが使用しているライブラリも含めた一覧は、[THIRD_PARTY.md](THIRD_PARTY.md)に掲載しています。<br>開発用の文書とテストは公開していません。<br>コードのコメントには、それらの文書やテストを参照している箇所があります。

ソースコードから起動する手順は、次のとおりです。

1. Node.js 24（24.24.0以上）をインストールします。
2. このリポジトリのフォルダーで、次の2つを順に入力します。
   ```
   npm install
   npm start
   ```
3. 表示されたURLをブラウザーで開きます。

---

## English summary

Capgras is a local desktop tool (Windows 11 / macOS 15+) that reviews a Japanese *Designated Psychiatrist (精神保健指定医)* case report written in the official Word template, and returns its findings as Word comments. Rule-based checks run entirely on your PC. The optional AI review sends a masked copy of the report to OpenAI using the user's own paid ChatGPT plan (Sign in with ChatGPT; the free plan is not supported), and is not available for cases in which the patient was under 13 during the care period; masking is not perfect, so users must review the outgoing text and follow their institution's rules on patient data. It does not write reports for you, does not guarantee passing the examination, is not a medical device, and is not endorsed by the Ministry of Health, Labour and Welfare or OpenAI. The UI and documents are in Japanese. Downloads: <https://capgras-app.com/>

Capgras itself is licensed under the Apache License 2.0, except for the MHLW materials: text and figures copied from MHLW documents, the original copies of Form 3-1, and the list of medical facility names derived from MHLW open data (see [NOTICE](NOTICE)). The name "Capgras" and its logo are not licensed; please rename modified versions. Pull requests and issues are not accepted; see [SECURITY.md](SECURITY.md) for security reports.
