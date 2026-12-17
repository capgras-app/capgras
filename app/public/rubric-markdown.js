'use strict';

// 評価基準の画面で、収録されている評価基準(rubrics/*.md)の本文を読みやすく描く。
// 原文の Markdown をそのまま出すと、行頭の rule_id や記号が読む邪魔になるため、
// 見出し・箇条書き・表・引用に整え、行頭の rule_id は本文から外して画面に出さず、担当の札を決めるのに使う(docs/画面/評価基準の画面.md)。
// 評価基準ファイルで使っている書き方だけを扱う小さな変換で、HTML は組み立てず DOM の部品を作る
// (innerHTML を使わないので、本文に < > が入っていても文字のまま出る)。
// parseRubricMarkdown は DOM に触れない純粋な関数で、tests/rubrics/rubric_markdown.test.js から確かめる。

(function attach(root) {
  const RULE_ID = /^`((?:HK|KH|CL|SR|GP)-[A-Z0-9][A-Z0-9-]*)`\s*/;
  const LIST_ITEM = /^(\s*)(?:([-*])|(\d+)\.)\s+(.*)$/;
  const COMMENT = /^\s*<!--.*-->\s*$/;

  // 行内の **太字** と `記号` を区切る。それ以外は文字のまま。
  function parseInline(text) {
    const parts = [];
    const pattern = /\*\*(.+?)\*\*|`([^`]+)`/g;
    let last = 0;
    let match;
    while ((match = pattern.exec(text))) {
      if (match.index > last) parts.push({ type: 'text', text: text.slice(last, match.index) });
      parts.push(match[1] !== undefined ? { type: 'strong', text: match[1] } : { type: 'code', text: match[2] });
      last = pattern.lastIndex;
    }
    if (last < text.length) parts.push({ type: 'text', text: text.slice(last) });
    return parts;
  }

  // 箇条書きの1項目。行頭の rule_id は本文から外して ruleId に分ける。
  function listItem(marker, number, body, level) {
    const ids = [];
    let id;
    while ((id = body.match(RULE_ID))) { ids.push(id[1]); body = body.slice(id[0].length); }
    return {
      level,
      number: number || null,
      ruleId: ids[0] || null,
      lines: [body],
      children: [],
    };
  }

  function splitRow(line) {
    return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
  }

  // ブロックの並び: heading / paragraph / list / table / quote
  function parseRubricMarkdown(source) {
    const lines = String(source || '').split(/\r?\n/);
    const blocks = [];
    let index = 0;
    while (index < lines.length) {
      const line = lines[index];
      // 空行と、アプリが時期の絞り込みに使う目印(<!-- applies:… -->)は出さない
      if (!line.trim() || COMMENT.test(line)) { index += 1; continue; }

      const heading = line.match(/^(#{1,3})\s+(.+?)\s*$/);
      if (heading) {
        blocks.push({ type: 'heading', level: heading[1].length, text: heading[2] });
        index += 1;
        continue;
      }

      if (/^\s*\|/.test(line)) {
        const rows = [];
        while (index < lines.length && /^\s*\|/.test(lines[index])) {
          // 見出しと本体の間の区切り行(|---|---|)は飛ばす
          if (!/^\s*\|[\s:|-]+\|?\s*$/.test(lines[index])) rows.push(splitRow(lines[index]));
          index += 1;
        }
        blocks.push({ type: 'table', head: rows[0] || [], rows: rows.slice(1) });
        continue;
      }

      if (/^>/.test(line)) {
        const paragraphs = [[]];
        while (index < lines.length && /^>/.test(lines[index])) {
          const text = lines[index].replace(/^>\s?/, '');
          if (text.trim()) paragraphs[paragraphs.length - 1].push(text);
          else if (paragraphs[paragraphs.length - 1].length) paragraphs.push([]);
          index += 1;
        }
        blocks.push({ type: 'quote', paragraphs: paragraphs.filter((group) => group.length) });
        continue;
      }

      if (LIST_ITEM.test(line)) {
        const items = [];
        let parent = null;
        let current = null;
        while (index < lines.length && lines[index].trim()) {
          const row = lines[index];
          const item = row.match(LIST_ITEM);
          if (item) {
            // 字下げのある項目は、直前の字下げのない項目の下に入れる(評価基準ファイルの入れ子は1段まで)
            const nested = item[1].length > 0 && parent;
            current = listItem(item[2], item[3], item[4], nested ? 1 : 0);
            current.sourceLine = index + 1;
            if (nested) parent.children.push(current);
            else { items.push(current); parent = current; }
          } else if (/^\s+\S/.test(row) && current) {
            // 字下げした続きの行(「  と認められるか。」)は、直前の項目の改行として足す
            current.lines.push(row.trim());
          } else {
            break;
          }
          index += 1;
        }
        blocks.push({ type: 'list', items });
        continue;
      }

      const paragraph = [];
      while (index < lines.length && lines[index].trim()
        && !/^(#{1,3}\s|>|\s*\|)/.test(lines[index]) && !LIST_ITEM.test(lines[index]) && !COMMENT.test(lines[index])) {
        paragraph.push(lines[index].trim());
        index += 1;
      }
      blocks.push({ type: 'paragraph', lines: paragraph });
    }
    return blocks;
  }

  // --- DOM への描画(ブラウザーでだけ使う) ---

  function appendInline(node, text) {
    for (const part of parseInline(text)) {
      if (part.type === 'text') node.append(part.text);
      else node.append(Object.assign(node.ownerDocument.createElement(part.type), { textContent: part.text }));
    }
  }

  function appendLines(node, lines) {
    lines.forEach((text, position) => {
      if (position > 0) node.append(node.ownerDocument.createElement('br'));
      appendInline(node, text);
    });
  }

  function renderList(doc, items, numbered, coverage) {
    const list = doc.createElement('ul');
    list.className = `rubric-list${numbered ? ' numbered' : ''}`;
    for (const item of items) {
      const mapped = coverage?.[item.sourceLine];
      if (mapped && !mapped.checks.length && !mapped.unmapped && !item.children.length) continue;
      // 担当で絞るときは、この項目ごとに出し入れする(rubrics.js)
      const li = Object.assign(doc.createElement('li'), { className: `rubric-filter-unit${notCheckedByApp(mapped) ? ' is-not-checked' : ''}` });
      // 担当が異なる内容をまとめた行では、各部分に担当を付ける。
      // タグの和集合を行全体へ付けて、全内容を両方が見るようには表示しない。
      const methods = (checks) => appRoles(checks).join('|');
      const coverageKey = (x) => JSON.stringify([methods(x.checks), !!x.unmapped, !!x.changed, x.scope || '']);
      if (mapped?.clauses?.length > 1 && new Set(mapped.clauses.map(coverageKey)).size > 1) {
        li.className = 'rubric-filter-unit rubric-grouped-item';
        for (const clause of mapped.clauses) {
          const clauseRow = doc.createElement('div'); clauseRow.className = `rubric-item rubric-clause${notCheckedByApp(clause) ? ' is-not-checked' : ''}`;
          const clauseText = doc.createElement('span'); clauseText.className = 'rubric-item-text';
          clauseText.append(clause.text);
          clauseRow.append(clauseText, renderCoverage(doc, clause));
          li.append(clauseRow);
          if (clause.limited && clause.scope) li.append(Object.assign(doc.createElement('p'), { className: 'rubric-coverage-note', textContent: clause.scope }));
        }
        list.append(li); continue;
      }
      const row = doc.createElement('div');
      row.className = 'rubric-item';
      const text = doc.createElement('span');
      text.className = 'rubric-item-text';
      if (item.number) text.append(`${item.number}. `);
      appendLines(text, item.lines);
      row.append(text);
      if (mapped || item.ruleId) row.append(renderCoverage(doc, mapped));
      li.append(row);
      if (mapped?.limited && mapped.scope) li.append(Object.assign(doc.createElement('p'), { className: 'rubric-coverage-note', textContent: mapped.scope }));
      if (item.children.length) li.append(renderList(doc, item.children, item.children.some((child) => child.number), coverage));
      list.append(li);
    }
    return list;
  }

  // 担当の札の並び(絞り込みの一覧の並び。rubrics.js)。札は項目の行の右上に、付いている分だけ横に並べる。
  // 札はアプリの担当だけにする。アプリが見ない項目(人が確かめるものを含む)は札を付けず、本文を薄くして示す
  // (「人が確認」と「確認しない」は、使う人にとってどちらも「アプリは見ない」で、分けても判断に使えないため)
  const ROLE_ORDER = ['記載チェック', 'AI添削', '申請セット確認'];
  const methodLabel = (method) => method === 'AIへの指示' ? 'AI添削' : method;
  const appRoles = (checks) => ROLE_ORDER.filter((role) => checks.some((x) => methodLabel(x.method) === role));
  // 対応を確かめられた項目で、アプリの担当がないもの(本文を薄くする)
  const notCheckedByApp = (mapped) => Boolean(mapped) && !mapped.unmapped && !appRoles(mapped.checks).length;
  // 札の名前は短くする。台帳の担当の値「申請セット確認」は画面の上の切替の名前「要件の確認」にそろえる
  const BADGE_TEXTS = { '申請セット確認': '要件の確認' };
  const badgeText = (label) => BADGE_TEXTS[label] ?? label;

  // 絞り込みの一覧に出す名前。どの資料でも同じ並びにする(項目がない担当を選ぶと0件になる)
  const FILTER_ROLES = ROLE_ORDER.map(badgeText);

  // 札は項目の行の右上に横に並べる(文末に続けると、最後の文だけの担当に読めるため)
  function renderCoverage(doc, mapped) {
    const badges = doc.createElement('div');
    badges.className = 'rubric-coverage';
    const labels = mapped ? appRoles(mapped.checks) : ['担当不明'];
    if (mapped?.unmapped) labels.push(mapped.checks.length ? '一部は担当不明' : '担当不明');
    if (mapped?.changed) labels.push('原文から変更あり');
    const colors = { 'AI添削': 'ai', '記載チェック': 'local', '申請セット確認': 'set' };
    for (const label of labels) {
      badges.append(Object.assign(doc.createElement('span'), {
        className: `rubric-check-badge${colors[label] ? ` rubric-check-${colors[label]}` : ''}`, textContent: badgeText(label),
      }));
    }
    return badges;
  }

  // 札のない行(アプリが見ない項目)には空の欄を置かない
  function appendBadges(row, badges) {
    if (badges.children.length) row.append(badges);
  }

  // skipTitle: 画面の見出しに資料名を出しているときは、本文の頭の同じ名前の見出し(# の行)を出さない
  function renderRubricMarkdown(doc, source, coverage = null, { skipTitle = false } = {}) {
    const fragment = doc.createDocumentFragment();
    for (const block of parseRubricMarkdown(source)) {
      if (block.type === 'heading' && block.level === 1 && skipTitle) continue;
      if (block.type === 'heading') {
        const node = doc.createElement(`h${block.level + 2}`);
        appendInline(node, block.text);
        fragment.append(node);
      } else if (block.type === 'paragraph') {
        const node = doc.createElement('p');
        appendLines(node, block.lines);
        fragment.append(node);
      } else if (block.type === 'list') {
        fragment.append(renderList(doc, block.items, block.items.some((item) => item.number), coverage));
      } else if (block.type === 'quote') {
        const node = doc.createElement('blockquote');
        for (const lines of block.paragraphs) {
          const paragraph = doc.createElement('p');
          appendLines(paragraph, lines);
          node.append(paragraph);
        }
        fragment.append(node);
      } else if (block.type === 'table') {
        const table = doc.createElement('table');
        const head = table.createTHead().insertRow();
        for (const cell of block.head) {
          const th = doc.createElement('th');
          appendInline(th, cell);
          head.append(th);
        }
        const body = table.createTBody();
        for (const cells of block.rows) {
          const row = body.insertRow();
          for (const cell of cells) appendInline(row.insertCell(), cell);
        }
        const wrapper = doc.createElement('div');
        wrapper.className = 'rubric-table';
        wrapper.append(table);
        fragment.append(wrapper);
      }
    }
    return fragment;
  }

  // 紙面の幅に合わせた折り返しだけをつなぎ、箇条書き・注記の区切りは残す。
  // 元資料と生成物の本文は変えず、画面に出す際にだけ適用する。
  function reflowSourceText(source) {
    const paragraphs = [];
    let previousBlank = false;
    for (const raw of source.replace(/\r\n/g, '\n').split('\n')) {
      const line = raw.trim();
      if (!line) { previousBlank = true; continue; }
      // ＜・【で始まる行は、前の行が文の切れ目で終わるときだけ新しい段落にする(「【現病歴】の」の次の「＜入院時の状況＞」は文の続き)
      const previousEnds = !paragraphs.length || /[。：:）)＞>】」]$/.test(paragraphs[paragraphs.length - 1]);
      const startsBlock = /^(?:[・●○□☐※①-⑳]|[ア-ン][\s　]|[（(][0-9０-９一二三四五六七八九十]+[）)]|[0-9０-９]+[.．、]|注[0-9０-９]*[：:]|[（(]注[）)]|第[0-9０-９]+症例)/.test(line)
        || (/^[＜<【]/.test(line) && previousEnds);
      if (!paragraphs.length || previousBlank || startsBlock) paragraphs.push(line);
      else paragraphs[paragraphs.length - 1] += line;
      previousBlank = false;
    }
    return paragraphs.join('\n');
  }

  // 行頭の記号(・ ※1 ① ア (1) 1. 注: など)。折り返した2行目以降を記号の後ろの文頭にそろえるため、記号を本文から分ける
  // 丸数字は後ろに空白があるときだけ記号にする(「⑦-1 の期間」「⑥に記載した」は欄の番号を指す文の頭)
  const LINE_MARK = /^([・●○]|※[0-9０-９]*|[①-⑳](?=[\s　])|[ア-ン](?=[\s　])|[（(][0-9０-９一二三四五六七八九十]+[）)]|[0-9０-９]+[.．、]|注[0-9０-９]*[：:]|[（(]注[）)])([\s　]*)/;
  // 出典の本文を、段落ごとの行に組む。行頭に記号がある段落は記号と本文を分けてぶら下げる
  function appendSourceText(doc, node, source) {
    // 行頭の□は紙のチェックリストの記入欄で、画面では押せず意味がないので出さない(行の区切りは残す)
    const paragraphs = reflowSourceText(source).split('\n').map((paragraph) => paragraph.replace(/^[□☐][\s　]*/, ''));
    paragraphs.forEach((paragraph, position) => {
      const line = Object.assign(doc.createElement('span'), { className: 'rubric-source-line' });
      const mark = paragraph.match(LINE_MARK);
      let body = line;
      let rest = paragraph;
      if (mark && mark[0].length < paragraph.length) {
        line.className += ' is-hanging';
        line.append(Object.assign(doc.createElement('span'), { className: `rubric-source-mark${mark[2] ? ' has-gap' : ''}`, textContent: mark[1] }));
        body = Object.assign(doc.createElement('span'), { className: 'rubric-source-body' });
        line.append(body);
        rest = paragraph.slice(mark[0].length);
      }
      appendUnbroken(doc, body, rest);
      node.append(line);
    });
  }

  // 「＜入院時の状況＞」のような見出しの名前は、途中で折り返さない。＜は括弧の禁則が効かず、行末に＜だけが残って読みにくいため
  function appendUnbroken(doc, node, text) {
    String(text).split(/(＜[^＜＞\n]{1,20}＞)/).forEach((piece, i) => {
      if (!piece) return;
      if (i % 2) node.append(Object.assign(doc.createElement('span'), { className: 'rubric-nobr', textContent: piece }));
      else node.append(piece);
    });
  }

  // 様式3-1 の項目が様式のどの部分のものか(台帳の箇所名の頭で決まる)。左の一覧で部分へ飛ぶ目次に使う
  const FORM_PARTS = [['表紙', '表紙'], ['関係法規', '関係法規欄'], ['本文', '本文']];
  function formPartOf(location) {
    const hit = FORM_PARTS.find(([head]) => String(location || '').startsWith(head));
    return hit ? hit[1] : null;
  }
  // 左の一覧の目次に出す名前。公的資料の一番上の見出しは長く、左の列(約10字)に収まらないので、番号を残した短い名前にする。
  // 空白を除いた見出しの文で引く。null は目次に出さない見出し(本文の前置き)。ここにない見出し(推奨基準など)はそのまま出す
  const TOC_LABELS = new Map(Object.entries({
    '１．基礎的事項': '1 基礎的事項',
    '２．症例内容': '2 症例内容',
    '＜行動制限に関する事項＞': '行動制限',
    'はじめに': null,
    '１症例選択に係る留意事項について': '1 症例選択',
    '２レポート又は臨床記録としての留意事項について': '2 臨床記録',
    '３法制度を踏まえたレポートとしての留意事項について': '3 法制度',
    '４レポート提出に際しての留意事項について': '4 レポート提出',
    '○様式３－１ケースレポート': '様式3-1',
    '○様式３－２ケースレポート一覧': '様式3-2',
    '１精神科実務経験及び医療実務経験について': '1 実務経験',
    '２指定医の指定申請時に提出するケースレポートについて': '2 ケースレポート',
    '３指導医について': '3 指導医',
    '４口頭試問の実施について': '4 口頭試問',
    '５ケースレポート及び口頭試問の評価基準について': '5 評価基準',
    '６指定医の指定に係るその他の事項について': '6 その他の事項',
    '７研修について': '7 研修',
    '８指定後における事務取扱いについて': '8 指定後の事務',
  }));
  function tocLabel(text) {
    const key = String(text || '').replace(/\s+/g, '');
    return TOC_LABELS.has(key) ? TOC_LABELS.get(key) : String(text || '').trim();
  }

  // 目次の行き先に印を付け、目次の名前を並びの順に返す。様式3-1 は部分の頭(描くときに印を付けてある)、
  // ほかの資料は一番上の見出し(公的資料の1段目の小見出し、推奨基準の ## の見出し)。行き先が2つ未満なら目次を作らない
  function markTocStarts(content) {
    const form = [...(content.querySelectorAll?.('[data-form-part-start]') || [])];
    if (form.length) return form.map((node) => node.dataset.formPartStart);
    const labels = [];
    for (const node of [...(content.children || [])]) {
      const top = node.tagName === 'H4' || (node.tagName === 'H3' && node.classList?.contains('level-1'));
      const label = top ? tocLabel(node.textContent) : null;
      if (!label) continue;
      node.dataset.formPartStart = label;
      labels.push(label);
    }
    return labels.length >= 2 ? labels : [];
  }

  // 部分の頭(start)から、次の部分の頭の手前までで、最初に見えているもの。担当で絞って頭の小見出しが隠れたときは、
  // その部分で次に見えているものを返す。部分の中がすべて隠れていれば null
  function formPartTarget(start) {
    for (let node = start; node; node = node.nextElementSibling) {
      if (node !== start && node.dataset?.formPartStart) break;
      if (!node.hidden) return node;
    }
    return null;
  }

  // 読んでいる部分: 頭が limit を過ぎた最後の部分。どれも過ぎていなければ最初の部分。
  // ページの下端まで来たら最後の部分(最後の部分が短いと、頭が limit まで上がらないため)。
  // ただし目次で押した所(pinned)が見えていれば、下端でも押した所(後ろの所も短いと、押した所の頭も上まで上がらないため)。
  // items は [{ part, top }] で、top が null の部分(見えている項目がない)は数えない
  function currentFormPart(items, limit, atBottom, pinned = null) {
    const shown = items.filter((item) => item.top !== null);
    if (!shown.length) return null;
    if (atBottom && pinned && shown.some((item) => item.part === pinned)) return pinned;
    if (atBottom) return shown[shown.length - 1].part;
    let current = shown[0].part;
    for (const item of shown) if (item.top <= limit) current = item.part;
    return current;
  }

  // 様式3-1 は、原本の順に原文を出し、その下に「確かめること」を1行ずつ担当の札つきで出す。
  // 原文の行の札は、その設問に当てはまる共通の確認の担当のうち、確かめることに出てこないもの(summary.methods)。
  // 判定との対応を確かめられないとき(coverage が null)は、古い文を出さずに「担当不明」の札だけを出す。
  // 早見表から飛ぶ先の id(引用の id の記号を - にする)
  const summaryAnchor = (id) => `rubric-${String(id).replace(/[^A-Za-z0-9_-]/g, '-')}`;

  // 根拠の条文も原文なので、原文と同じ文字で1行目の後ろに続ける(設問の文のすぐ後ろが原本の位置のため)
  function appendLaw(doc, text, law) {
    const span = Object.assign(doc.createElement('span'), { className: 'rubric-summary-law', textContent: law });
    const first = text.children?.[0];
    const body = first ? [...(first.children || [])].find((node) => String(node.className || '').includes('rubric-source-body')) : null;
    (body ?? first ?? text).append(span);
  }

  function renderSummarySection(doc, section, keyWidth) {
    const summary = section.summary;
    if (summary.intro) return renderIntro(doc, section.displayText, keyWidth);
    const article = Object.assign(doc.createElement('article'), {
      className: `rubric-source-section keyed key-w${keyWidth} rubric-summary${summary.common ? ' rubric-summary-common' : ''}`,
    });
    if (!summary.common) article.id = summaryAnchor(section.id);
    article.append(Object.assign(doc.createElement('h4'), { className: 'rubric-source-key', textContent: summary.key || '' }));
    const body = Object.assign(doc.createElement('div'), { className: 'rubric-source-rows' });
    if (summary.common) {
      // 関係法規欄のどの設問にも同じ確認。原文の行はなく、下の確かめることがどこにかかるかを頭の名前で示す
      body.append(Object.assign(doc.createElement('p'), { className: 'rubric-summary-common-label', textContent: '以下のどの設問にも' }));
      if (!section.coverage) body.append(renderCoverage(doc, null));
    } else {
      const notChecked = section.coverage && notCheckedByApp(section.coverage);
      // 札のある原文の行と、アプリが見ない原文の行は、担当で絞るときに出し入れする
      const unitClass = (section.coverage && summary.methods?.length) || notChecked ? ' rubric-filter-unit' : '';
      const unit = Object.assign(doc.createElement('div'), { className: `rubric-source-row${unitClass}${notChecked ? ' is-not-checked' : ''}` });
      const row = Object.assign(doc.createElement('div'), { className: 'rubric-item' });
      const text = Object.assign(doc.createElement('span'), { className: 'rubric-item-text rubric-source-text' });
      appendSourceText(doc, text, section.displayText);
      if (summary.law) appendLaw(doc, text, summary.law);
      row.append(text);
      if (!section.coverage) appendBadges(row, renderCoverage(doc, null));
      else if (summary.methods?.length) appendBadges(row, renderCoverage(doc, { checks: summary.methods.map((method) => ({ method, text: '' })) }));
      unit.append(row);
      body.append(unit);
    }
    if (section.coverage && summary.checks.length) {
      const list = Object.assign(doc.createElement('ul'), { className: 'rubric-summary-checks' });
      for (const check of summary.checks) {
        const item = Object.assign(doc.createElement('li'), { className: `rubric-item rubric-filter-unit${notCheckedByApp({ checks: [check] }) ? ' is-not-checked' : ''}` });
        const text = Object.assign(doc.createElement('span'), { className: 'rubric-item-text' });
        appendSourceText(doc, text, check.text);
        item.append(text);
        appendBadges(item, renderCoverage(doc, { checks: [check] }));
        list.append(item);
      }
      body.append(list);
    }
    // 補足も判定との対応に基づく文なので、対応を確かめられないときは出さない
    if (section.coverage && section.sourceNote) body.append(Object.assign(doc.createElement('p'), { className: 'rubric-source-note', textContent: section.sourceNote }));
    article.append(body);
    return article;
  }

  // 様式3-1 の表紙の早見表。欄ごとに、アプリの担当の札と、その欄に触れる原文への行き先を並べる。
  // 原文では1つの欄が注意事項・注釈の何か所にも分かれて出てくるので、欄から見た入口にする。
  // 担当を確かめられないとき(methods が null)は札を出さない
  function renderFormFields(doc, fields) {
    const wrap = Object.assign(doc.createElement('div'), { className: 'rubric-form-fields' });
    const table = doc.createElement('table');
    const caption = Object.assign(doc.createElement('caption'), { className: 'sr-only', textContent: '表紙の欄ごとの担当と、その欄に触れる原文' });
    const head = doc.createElement('thead');
    const headRow = doc.createElement('tr');
    for (const label of ['欄', '担当', '原文']) headRow.append(Object.assign(doc.createElement('th'), { scope: 'col', textContent: label }));
    head.append(headRow);
    const tbody = doc.createElement('tbody');
    for (const field of fields) {
      // 欄の行も担当で絞るときの単位にする(札の担当で出し入れし、アプリが見ない欄は隠れる)
      const tr = Object.assign(doc.createElement('tr'), { className: 'rubric-filter-unit' });
      const notChecked = Array.isArray(field.methods) && !field.methods.length;
      tr.append(Object.assign(doc.createElement('th'), { scope: 'row', className: `rubric-form-field-name${notChecked ? ' is-not-checked' : ''}`, textContent: field.label }));
      const methods = doc.createElement('td');
      if (field.methods?.length) appendBadges(methods, renderCoverage(doc, { checks: field.methods.map((method) => ({ method, text: '' })) }));
      tr.append(methods);
      const links = Object.assign(doc.createElement('td'), { className: 'rubric-form-field-links' });
      for (const link of field.links) {
        const anchor = Object.assign(doc.createElement('a'), { className: 'rubric-form-field-link', href: `#${summaryAnchor(link.id)}`, textContent: link.label });
        anchor.dataset.target = summaryAnchor(link.id);
        links.append(anchor);
      }
      tr.append(links);
      tbody.append(tr);
    }
    table.append(caption, head, tbody);
    wrap.append(table);
    return wrap;
  }

  const pdfUrl = (entry) => (entry.sourceUrl && /^https:\/\/www\.mhlw\.go\.jp\/content\/[0-9]+\.pdf$/.test(entry.sourceUrl) ? entry.sourceUrl : null);

  // 別の窓で開くことを、枠の外へ出る矢印のアイコンで示す(DESIGN.md 第11節)
  function appendExternalIcon(doc, link) {
    if (!doc.createElementNS) return;
    const svgNs = 'http://www.w3.org/2000/svg';
    const icon = doc.createElementNS(svgNs, 'svg');
    for (const [name, value] of Object.entries({ class: 'icon', viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false', fill: 'none',
      stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) icon.setAttribute(name, value);
    const path = doc.createElementNS(svgNs, 'path');
    path.setAttribute('d', 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5');
    icon.append(path);
    link.append(icon);
  }

  // 資料の全文の PDF へのリンク。画面の見出し(資料名)の右に置く(rubrics.js)
  function renderSourceLink(doc, entry) {
    if (!pdfUrl(entry)) return null;
    const wrapper = Object.assign(doc.createElement('span'), { className: 'rubric-source-link-tip' });
    const link = Object.assign(doc.createElement('a'), { className: 'rubric-source-link', href: entry.sourceUrl, target: '_blank', rel: 'noopener noreferrer' });
    appendExternalIcon(doc, link);
    // 「PDFを開く」とアイコンで行き先が分かるので、ツールチップは付けない(読み上げ用の名前だけ補う)
    link.append('PDFを開く');
    link.setAttribute('aria-label', '資料の全文をPDFで開く');
    wrapper.append(link);
    return wrapper;
  }

  // 箇所名を、まとまりの名前(小見出し)と項目の番号に分ける。
  // 「2 措置入院①」は「2 措置入院」の下の「①」にし、番号を本文の左の列に置けるだけ短くする
  function splitLocation(location) {
    const matched = /^([0-9]+ \S+?)([①-⑳].*)$/u.exec(location || '');
    return matched ? { group: matched[1], key: matched[2] } : { group: null, key: location || '' };
  }

  // 注記(「1①※」「2(2)ア 注」、番号のない項目の「注」)は、直前の項目の続きとして同じ項目の中に出す
  function noteBase(key) {
    const matched = /^(.*?)(?:※| ?注)$/u.exec(key);
    return matched ? matched[1] : null;
  }

  // 行の置き場所。出典の生成物が原文の見出しの段(groups)と短い番号(key)を持つときはそれを使い、
  // 持たないときは箇所名から組む(「2 措置入院①」は「2 措置入院」の下の「①」)
  function placeOf(section) {
    if (Array.isArray(section.groups)) return { groups: section.groups, key: section.key || '' };
    const parts = splitLocation(section.location);
    return { groups: parts.group ? [parts.group] : null, key: parts.key };
  }

  // 番号の列の幅(em)。全角1字を 1、半角1字を 0.6 と数える
  function textEm(text) {
    let width = 0;
    for (const char of text) width += /[\x20-\x7e]/.test(char) ? 0.6 : 1;
    return width;
  }
  const KEY_WIDTH_MAX = 7;
  // 番号がこの幅(em)を超える出典は番号の列を作らず、箇所名を小見出しにする(箇所名の長い提出前チェックリスト)
  const KEY_COLUMN_LIMIT = 12;

  // 1つの引用の行(本文・担当の札・補足)。担当で絞るときは、この行ごとに出し入れする(rubrics.js)。
  // アプリが見ない項目は、札を付けずに本文を一段薄くして、確認する項目と見分けられるようにする
  function renderSourceRow(doc, section, extraClass = '') {
    // 続く項目への文の書き出し(「なお、…に基づき、」)。続く項目の頭なので、薄くせず札も付けない。
    // 担当で絞る対象にはせず、同じ項目の行がすべて隠れたときに項目ごと隠れる
    if (section.lead) {
      const unit = Object.assign(doc.createElement('div'), { className: `rubric-source-row rubric-source-lead${extraClass}` });
      const row = Object.assign(doc.createElement('div'), { className: 'rubric-item' });
      const text = Object.assign(doc.createElement('span'), { className: 'rubric-item-text rubric-source-text' });
      appendSourceText(doc, text, section.displayText ?? section.text);
      row.append(text);
      unit.append(row);
      return unit;
    }
    const notChecked = notCheckedByApp(section.coverage) ? ' is-not-checked' : '';
    const unit = Object.assign(doc.createElement('div'), { className: `rubric-source-row rubric-filter-unit${extraClass}${notChecked}` });
    const row = doc.createElement('div');
    row.className = 'rubric-item';
    const sourceText = section.displayText ?? section.text;
    // アプリが見ない部分の補足は、札の下の右に置く。左の列は原文、右の列はアプリの説明と場所で分け、
    // 原文の注記(本文の下の「※…」)とも、札のない確認しない項目とも見分けられるようにする
    const coverageWithNote = () => {
      const badges = renderCoverage(doc, section.coverage);
      if (section.coverage?.scope) badges.append(Object.assign(doc.createElement('p'), {
        className: 'rubric-scope-note', textContent: section.coverage.scope,
      }));
      return badges;
    };
    if (section.figure && /^\/source-figures\/besshi1-[a-z-]+\.png$/.test(section.figure.src)) {
      row.classList.add('rubric-source-diagram');
      const figure = Object.assign(doc.createElement('div'), { className: 'rubric-item-text rubric-source-figure' });
      // 図は一覧の幅で十分に読めるので、別に開くリンクは付けない
      const scroll = Object.assign(doc.createElement('div'), { className: 'rubric-source-figure-scroll', tabIndex: 0 });
      scroll.append(Object.assign(doc.createElement('img'), { src: section.figure.src, alt: section.figure.alt, loading: 'lazy' }));
      figure.append(scroll);
      row.append(figure);
    } else {
      const text = Object.assign(doc.createElement(section.heading ? 'strong' : 'span'), { className: 'rubric-item-text rubric-source-text' });
      // 別紙1(S6)も、紙面の幅の折り返しをつなぐ。図は画像で出すので、文の項目(冒頭)だけが対象になる。
      appendSourceText(doc, text, sourceText);
      row.append(text);
      // 担当の札は行の右上に置き、項目全体の担当と読めるようにする
      if (!section.heading) appendBadges(row, coverageWithNote());
    }
    if (section.figure && !section.heading) row.append(coverageWithNote());
    unit.append(row);
    if (section.coverage && section.sourceNote) unit.append(Object.assign(doc.createElement('p'), {
      className: 'rubric-source-note', textContent: section.sourceNote,
    }));
    return unit;
  }

  // 番号の項目の引用が、その番号の行の前に見出しのまとまり全体への導入の文
  // (「次の場合には、次の点について…記載すること。」)を含むとき、導入の文と番号の行に分ける。
  // 導入の文はア・イ・ウ全体にかかるので、アの本文に入れると、アだけの文に読めるため
  function splitLead(section, key) {
    if (!key || section.figure || section.heading) return null;
    const lines = (section.displayText ?? section.text).split('\n');
    const at = lines.findIndex((line, index) => index > 0 && line.trim().startsWith(key)
      && /^[\s　]/.test(line.trim().slice(key.length)));
    if (at < 1) return null;
    return {
      intro: lines.slice(0, at).join('\n'),
      rest: [lines[at].trim().slice(key.length).trim(), ...lines.slice(at + 1)].join('\n'),
    };
  }

  // 見出しのまとまり全体への導入の文。番号を付けず、札も付けない(担当で絞るときは、すぐ後の項目と一緒に出し入れする。rubrics.js)
  // 番号の列は空けて、ほかの番号のない文と同じく本文の列に置く
  function renderIntro(doc, text, keyWidth) {
    const article = Object.assign(doc.createElement('article'), { className: `rubric-source-section keyed key-w${keyWidth} rubric-source-intro` });
    const body = Object.assign(doc.createElement('span'), { className: 'rubric-item-text rubric-source-text' });
    appendSourceText(doc, body, text);
    article.append(Object.assign(doc.createElement('h4'), { className: 'rubric-source-key', textContent: '' }), body);
    return article;
  }

  // 出典の本文。資料名は画面の見出し(rubrics.js)に出すので、ここでは項目だけを組む。
  // 項目の番号は本文の左の列に置き(1項目を1段で読めるようにする)、番号の前の共通の部分は小見出しにまとめる
  function renderSourceSections(doc, entry) {
    const fragment = doc.createDocumentFragment();
    // 注の印(「注」「①※」の※)は番号の列の幅に数えない(番号のない資料の「注」だけでは番号の列を作らない)
    const keys = entry.sections.filter((section) => !section.summary).map((section) => {
      const { key } = placeOf(section);
      return noteBase(key) ?? key;
    });
    const widest = Math.max(0, ...keys.map(textEm));
    const keyed = widest > 0 && widest <= KEY_COLUMN_LIMIT;
    const keyWidth = Math.min(KEY_WIDTH_MAX, Math.max(2, Math.ceil(widest)));
    let groups = []; // 今出している見出しの段
    let previous = null; // 直前の項目 { rows, key, group }
    let formPart = null; // 直前の様式3-1 の項目の部分
    // 様式3-1 の番号の列の幅は、様式全体の一番長い番号(「12-1」)に合わせる(部分をまたいで原文の書き出しをそろえる)
    const summaryKeyWidth = Math.min(KEY_WIDTH_MAX, Math.max(2, Math.ceil(Math.max(0,
      ...entry.sections.filter((section) => section.summary).map((section) => textEm(section.summary.key || ''))))));
    let fieldsShown = false; // 表紙の早見表を出したか
    // 見出しの段のうち、変わった段から下を出す。1段目は小見出し、2段目から下は一回り小さい見出しにする
    const addGroups = (names) => {
      let same = 0;
      while (same < names.length && same < groups.length && names[same] === groups[same]) same += 1;
      // 上の段に戻ったとき(見出しのまとまり全体への注など)は、見出しを出さずに戻ったことだけを返す
      const closed = names.length < groups.length && same === names.length;
      for (let level = same; level < names.length; level += 1) {
        // 段は class の level-1〜 で持つ(担当で絞るとき、rubrics.js が下の段の見出しを数えないために使う)
        fragment.append(Object.assign(doc.createElement('h3'), {
          className: `rubric-source-group level-${level + 1}${level === 0 ? '' : ' is-sub'}`, textContent: names[level],
        }));
      }
      groups = names;
      return closed;
    };
    for (const [index, source] of entry.sections.entries()) {
      let section = source;
      if (section.summary) {
        const before = fragment.lastChild ?? null;
        addGroups(section.summary.groups || []);
        previous = null;
        // 表紙の早見表は【表紙】の見出しのすぐ下に置く
        if (!fieldsShown && Array.isArray(entry.formFields) && section.summary.groups?.[0] === '【表紙】') {
          fragment.append(renderFormFields(doc, entry.formFields));
          fieldsShown = true;
        }
        const article = renderSummarySection(doc, section, summaryKeyWidth);
        fragment.append(article);
        // 部分(表紙・関係法規欄・本文)の項目と、部分の始まり(その頭の小見出し)に印を付け、左の目次の行き先にする
        const part = formPartOf(section.location);
        if (part && article.dataset) {
          article.dataset.formPart = part;
          if (part !== formPart) {
            const start = before ? before.nextSibling : fragment.firstChild;
            if (start?.dataset) start.dataset.formPartStart = part;
          }
        }
        if (part) formPart = part;
        continue;
      }
      const place = placeOf(section);
      const base = noteBase(place.key);
      // 番号の列を作らない出典で見出しの段がないときは、箇所名そのものを小見出しにする(注記は元の箇所名の小見出しの下に続ける)
      const sectionGroups = place.groups ?? (keyed ? [] : [(base ?? place.key)].filter(Boolean));
      const sectionKey = keyed || place.groups ? place.key : sectionGroups.join('\n');
      const groupKey = sectionGroups.join('\n');
      const isNote = Boolean(previous) && base !== null && previous.key === base && previous.group === groupKey;
      // 番号のない行は、箇所名まで同じときだけ同じ項目の続きにする(見出しの直下の文の続きなど)
      const isSame = Boolean(previous) && keyed && previous.key === sectionKey && previous.group === groupKey
        && (sectionKey !== '' || previous.location === section.location);
      if (isNote || isSame) {
        previous.rows.append(renderSourceRow(doc, section, isNote ? ' rubric-source-subnote' : ' rubric-source-continued'));
        continue;
      }
      const closed = addGroups(sectionGroups);
      // 番号のない確認しない文で、同じ見出しの番号の項目がすぐ後に続くもの(「次の症例について…留意すること。」)は、
      // 確認しない項目ではなく続く項目への導入なので、薄くせずに導入の文として出す
      const next = entry.sections[index + 1];
      if (keyed && !place.key && section.coverage?.notChecked && next && !next.summary && placeOf(next).key
        && placeOf(next).groups?.join('\n') === groupKey) {
        fragment.append(renderIntro(doc, section.displayText ?? section.text, keyWidth));
        previous = null;
        continue;
      }
      const lead = keyed ? splitLead(section, place.key) : null;
      if (lead) {
        fragment.append(renderIntro(doc, lead.intro, keyWidth));
        section = { ...section, displayText: lead.rest };
      }
      const article = doc.createElement('article');
      const rows = Object.assign(doc.createElement('div'), { className: 'rubric-source-rows' });
      if (keyed) {
        article.className = `rubric-source-section keyed key-w${keyWidth}`;
        article.append(Object.assign(doc.createElement('h4'), { className: 'rubric-source-key', textContent: place.key }));
      } else {
        article.className = 'rubric-source-section';
      }
      // 見出しのまとまり全体にかかる注は、直前の見出しの下の項目と離して置く
      // depth-N は、その注がどの段の見出しに属するか(担当で絞るとき、下の段の見出しの範囲をここで切るため)
      if (closed) article.className += ` is-group-note depth-${sectionGroups.length}`;
      rows.append(renderSourceRow(doc, section));
      article.append(rows);
      fragment.append(article);
      previous = { rows, key: sectionKey, group: groupKey, location: section.location };
    }
    return fragment;
  }

  const api = { parseInline, parseRubricMarkdown, renderRubricMarkdown, renderSourceSections, renderSourceLink, reflowSourceText, formPartOf, tocLabel, markTocStarts, formPartTarget, currentFormPart, FILTER_ROLES };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.RubricMarkdown = api;
}(typeof window === 'undefined' ? globalThis : window));
