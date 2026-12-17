# Capgras（指定医ケースレポートの点検・添削）

精神保健指定医の新規申請に出すケースレポート（様式3-1のWordファイル）を、点検・添削するアプリです。<br>厚生労働省の公開資料に基づく基準で、直したほうがよい所を**Wordのコメント**で返します。<br>自分のPCの中で動きます。

> **使う前に必ず読んでください**
>
> **保証しないこと**
>
> - レポートを代わりに書くアプリではありません。<br>指摘を見て直すのは、書いた本人です。<br>AIの指摘に文の例が付くことがありますが、そのまま写さず、自分の症例に合わせて書いてください。
> - 審査の合格は保証しません。<br>指摘には漏れや誤りがあります。結果は見直しの参考にしてください。<br>直すかどうか、提出してよいかは、自分で判断してください。
> - 厚生労働省・OpenAIや審査の関係機関が作ったもの・認めたものではありません。<br>診療に使うアプリでもありません。
> - 基準は、下の「[基準の版](#基準の版)」の時点のものです。<br>様式や要領が改定されると、古い基準のまま点検・添削することになります。
>
> **AI添削の送信**
>
> - AI添削では、レポートの表紙・関係法規欄・本文を外部のAI（OpenAI）へ送ります。<br>送る前に患者のイニシャル・生年月日・性別、日付、表紙の医療機関名、指導医の氏名などを自動でマスキングしますが、完全ではありません。<br>送るもの・送り先は、[PRIVACY.md](PRIVACY.md)にあります。
> - 診療の期間に患者が13歳未満だった症例は、AI添削できません。<br>ChatGPTのプランを使う方式の利用規約に当たりうるためです。
>
> **AI添削の前に、自分で確かめること**
>
> - 「モデル改善に協力する」をオフにしているか<br>ChatGPTの設定の「データコントロール」にあります。
> - 外部へ送ってよいか<br>マスキングした内容でも、所属する施設の規程で送れないことがあります。
> - 個人を特定できる情報が残っていないか<br>AIへ送る前の画面で確かめられます。
> - 申請の決まりで、AIの利用が制限されていないか
>
> 利用条件は、[ライセンスと利用条件.txt](ライセンスと利用条件.txt)にあります。使う前に読んでください。

## 何をするか

| 機能 | 中身 | 外への送信 |
|---|---|---|
| 記載チェック | 決まった規則で確かめられる所を点検します。<br>例：表紙・関係法規欄・日付・文字数、表紙と本文の入院形態の違い | なし |
| AI添削 | 読んで判断する所をAIが添削し、指摘ごとに根拠の基準を示します。<br>例：診断根拠・経過・法令の要件の書き方 | あり<br>マスキングしたレポートを、利用者自身のChatGPTのアカウントでOpenAIへ送ります。 |
| Wordに保存 | 指摘をWordのコメントとして付けた`〜_添削済.docx`を保存します。<br>元のファイルは変えません。 | なし |
| 要件の確認 | 症例の組み合わせが要件を満たすか、様式1-1・様式3-2がレポートと合っているかを確かめます。<br>ケースレポート5症例と様式1-1・様式3-2のWordファイルを、1つからでも読み込めます。 | なし |
| 評価基準の画面 | 点検・添削に使う基準と、その出典（厚生労働省の資料の抜粋）を読めます。<br>独自の基準（追加ルール）を1件ずつ足せます。 | なし |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="screenshots/app-dark.webp">
  <img src="screenshots/app-light.webp" alt="Capgrasの画面。記載チェックとAI添削が済み、記載チェックの指摘4件・AIによる指摘2件と、本文の文字数が出ている">
</picture>

画面は、架空の内容で作ったレポートを読み込んだものです。

## 必要なもの

- **Windows 11**、または**macOS 15以降**（Appleシリコン・Intel）
- **令和7年2月版**の様式3-1で書いたケースレポート<br>令和6年4月版は、案内を出して断ります。<br>様式1-1・様式3-2には版の表記がないので、版では見分けません。
- Microsoft Word<br>保存した`〜_添削済.docx`を開くために使います。
- ChatGPTの**有料プラン**（Plusなど）のアカウント<br>AI添削を使うときだけ必要です。無料プランでは、OpenAIが許可しないので使えません。<br>画面の「Continue with ChatGPT」からブラウザーでログインし、自分のプランの利用枠で添削します。<br>Capgrasに料金はかかりません。

Node.jsなど、動かすのに必要なものは配布のZIPに入っています。

## インストールと使い方

配布のZIPは、[ダウンロードのページ](https://app.capgras.workers.dev/)からダウンロードします。<br>展開し、中の使い方のファイルのとおりにインストールしてください。<br>詳しい手順と困ったときは、ダウンロードのページの[インストールの手順](https://app.capgras.workers.dev/install.html)にあります。

| | 配布のZIP | 使い方 |
|---|---|---|
| Windows | `Capgras-<バージョン>.zip` | [使い方.txt](使い方.txt) |
| Mac | `Capgras-<バージョン>-mac.zip` | [使い方_Mac.txt](使い方_Mac.txt)<br>ZIPの中では`使い方.txt`という名前です。 |

**正規の配布元は、このリポジトリと、上のダウンロードのページだけです。**<br>ほかの場所で配られている同じ名前のファイルは、手を加えられているおそれがあります。

## 基準の版

点検・添削の基準は、次の厚生労働省の資料から作っています（2026-12-11に掲載を確かめた版）。<br>資料の出典と、抜粋の扱いは、[NOTICE](NOTICE)にあります。

- 様式3-1 ケースレポート（令和7年2月版）
- ケースレポート及び口頭試問の評価基準（第3回改訂：令和7年1月31日）
- 精神保健指定医申請時のケースレポート記述上の配慮について（最終改正：令和7年1月31日）
- 申請者用チェックリスト（令和7年6月12日）
- 精神保健指定医の新規申請等に係る事務取扱要領と別紙1（最終の一部改正：令和7年1月31日）
- 昭和63年厚生省告示第130号（最終改正：令和5年3月30日）

## 推奨基準と追加ルール

厚生労働省の資料のほかに、次の2つの基準を使います。<br>どちらも「評価基準」の画面で読めます。

- **推奨基準**：作成者が添削で使っている基準です。<br>公的基準でも、特定の医療機関の取り決めでもありません。表記など、作成者の好みも入っています。
- **追加ルール**：利用者が1件ずつ足せる、独自の基準です。<br>足した基準は、編集・削除もできます。

推奨基準の指摘が合わないときは、次のどちらかで外せます。

- 1件だけ外す：指摘にマウスを乗せ、「スキップ」を押します。<br>その指摘は、Wordに入りません。
- AI添削で使わない：「評価基準」の画面の推奨基準で、「AI添削に使う」のスイッチをオフにします。<br>追加ルールは使い続けます。

## ほかの文書

| 知りたいこと | 文書 |
|---|---|
| 送るもの・送り先 | [PRIVACY.md](PRIVACY.md) |
| 利用条件 | [ライセンスと利用条件.txt](ライセンスと利用条件.txt) |
| バージョンごとの変更 | [CHANGELOG.md](CHANGELOG.md) |
| 安全に関わる問題の知らせ方 | [SECURITY.md](SECURITY.md) |
| ライセンス・資料の出典・他者のソフトウェア | 下の「[ライセンスと名前](#ライセンスと名前)」 |

## ライセンスと名前

- Capgras本体のライセンスは、[Apache License 2.0](LICENSE)です。<br>厚生労働省の資料から写した文・図、様式3-1の原本、厚生労働省のオープンデータから作った医療機関名の一覧は対象外で、厚生労働省の利用規約に従います。<br>詳しくは[NOTICE](NOTICE)にあります。
- 他者のソフトウェアの一覧は、[THIRD_PARTY.md](THIRD_PARTY.md)にあります。
- Capgrasの名前とロゴを使う権利は、このライセンスでは与えていません。<br>改変したものを配るときは、正規版と誤解されないよう、**改変版であることをはっきり書き、別の名前を使ってください**。
- 無償・無保証です。<br>使ったこと、または使えなかったことで生じた損害について、作成者は、故意または重大な過失があるときを除き、責任を負いません。

## 作成者への連絡

個人で作っています。<br>返事や対応の約束はできません。

- **患者情報や実際のレポートは、どの窓口にも送らないでください。**
- 安全に関わる問題（脆弱性・情報の漏えい）は、[SECURITY.md](SECURITY.md)の窓口へ知らせてください。
- 変更の提案（Pull Request）とIssueは受け付けていません。<br>ライセンスの範囲で、自由に複製して改変し、配ることはできます。<br>配るときは、上の「[ライセンスと名前](#ライセンスと名前)」のとおり、別の名前を使ってください。

## ソースについて

ここにあるのは、配布のZIPに入るアプリのソースです。<br>ビルドの手順はなく、フレームワークも使っていません。<br>Node.js 24の標準の機能のほかに直接使う部品は、Wordのファイルを扱うJSZipだけです。<br>JSZipが使う部品も含めた一覧は、[THIRD_PARTY.md](THIRD_PARTY.md)にあります。<br>開発用の文書とテストは公開していません。

ソースから動かす手順は、次のとおりです。

1. Node.js 24（24.24.0以上）をインストールします。
2. このリポジトリのフォルダーで、次の2つを順に入力します。
   ```
   npm install
   npm start
   ```
3. 表示されたURLをブラウザーで開きます。

---

## English summary

Capgras is a local desktop tool (Windows 11 / macOS 15+) that reviews a Japanese *Designated Psychiatrist (精神保健指定医)* case report written in the official Word template, and returns its findings as Word comments. Rule-based checks run entirely on your PC. The optional AI review sends a masked copy of the report to OpenAI using the user's own paid ChatGPT plan (Sign in with ChatGPT; the free plan is not supported), and is not available for cases in which the patient was under 13 during the care period; masking is not perfect, so users must review the outgoing text and follow their institution's rules on patient data. It does not write reports for you, does not guarantee passing the examination, is not a medical device, and is not endorsed by the Ministry of Health, Labour and Welfare or OpenAI. The UI and documents are in Japanese. Downloads: <https://app.capgras.workers.dev/>

Capgras itself is licensed under the Apache License 2.0, except for the MHLW materials: text and figures copied from MHLW documents, the original copies of Form 3-1, and the list of medical facility names derived from MHLW open data (see [NOTICE](NOTICE)). The name "Capgras" and its logo are not licensed; please rename modified versions. Pull requests and issues are not accepted; see [SECURITY.md](SECURITY.md) for security reports.
