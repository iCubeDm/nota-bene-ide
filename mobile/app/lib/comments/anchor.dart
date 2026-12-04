// The desktop's text anchors (web/src/core/anchors/resolve.ts, line for line): offsets into the "rendered text", with a
// quote and its context to find the place again when the text moved.
import 'package:markdown/markdown.dart' as md;
import 'package:nb_protocol/nb_protocol.dart';

export '../chat/markdown_syntax.dart' show parseMarkdown;

/// How much text before and after the quote an anchor keeps.
const anchorContext = 32;
const _fastContext = 8;

/// JavaScript's `slice`: the bounds are clamped instead of thrown on.
String _slice(String s, int start, [int? end]) {
  final a = start.clamp(0, s.length);
  final b = (end ?? s.length).clamp(a, s.length);
  return s.substring(a, b);
}

TextAnchor makeAnchor(AnchorSource source, String text, int start, int end) {
  if (start < 0 || end > text.length || start > end) {
    throw RangeError(
      'bad anchor range $start..$end for text of length ${text.length}',
    );
  }
  return TextAnchor(
    source: source,
    start: start,
    end: end,
    quote: text.substring(start, end),
    prefix: _slice(text, start - anchorContext, start),
    suffix: _slice(text, end, end + anchorContext),
  );
}

int _commonSuffix(String a, String b) {
  var n = 0;
  while (n < a.length &&
      n < b.length &&
      a[a.length - 1 - n] == b[b.length - 1 - n]) {
    n++;
  }
  return n;
}

int _commonPrefix(String a, String b) {
  var n = 0;
  while (n < a.length && n < b.length && a[n] == b[n]) {
    n++;
  }
  return n;
}

/// The stored offsets hold only while the text around them still reads as it did (see resolve.ts).
bool _offsetsHold(TextAnchor a, String text) {
  final start = a.start.toInt(), end = a.end.toInt();
  if (end > text.length || _slice(text, start, end) != a.quote) return false;
  final p = _slice(a.prefix, a.prefix.length - _fastContext);
  final s = _slice(a.suffix, 0, _fastContext);
  if (start < p.length ||
      _slice(text, start - p.length, start) != p ||
      _slice(text, end, end + s.length) != s) {
    return false;
  }
  if (a.prefix.length < anchorContext && start != a.prefix.length) return false;
  if (a.suffix.length < anchorContext && end + a.suffix.length != text.length) {
    return false;
  }
  return true;
}

({int start, int end})? resolveAnchor(TextAnchor a, String text) {
  final quote = a.quote;
  if (_offsetsHold(a, text)) {
    return (start: a.start.toInt(), end: a.end.toInt());
  }
  if (quote.isEmpty) return null;
  final origin = a.start.toInt();
  var best = -1, bestScore = -1, count = 0;
  for (var i = text.indexOf(quote); i != -1; i = text.indexOf(quote, i + 1)) {
    count++;
    final score =
        _commonSuffix(a.prefix, _slice(text, i - a.prefix.length, i)) +
        _commonPrefix(
          a.suffix,
          _slice(text, i + quote.length, i + quote.length + a.suffix.length),
        );
    if (score > bestScore ||
        (score == bestScore && (i - origin).abs() < (best - origin).abs())) {
      best = i;
      bestScore = score;
    }
  }
  if (count == 0) return null;
  if (count > 1 && bestScore == 0) return null;
  return (start: best, end: best + quote.length);
}

/// One text node of the Markdown and where its characters land in the rendered text: `map[i]` is the rendered offset
/// before raw character `i` (`map.length == text.length + 1`), as text.ts maps a DOM text node.
class TextRun {
  TextRun(this.node, this.raw);

  final md.Node node;

  /// what the node shows: its text, or a math node's source as the desktop shows it (`$tex$`)
  final String raw;
  int start = -1;
  final map = <int>[];
}

class RenderedText {
  RenderedText(this.text, this.runs, this.blocks, [this.items = const []]);

  /// the desktop's anchor text model (web/src/core/anchors/text.ts): whitespace runs as one space, block boundaries as a
  /// space, the ends trimmed
  final String text;
  final List<TextRun> runs;

  /// where each top-level node starts in [text], in the order of the nodes
  final List<int> blocks;

  /// Per top-level node, the part of [text] each of its items covers, in document order (a parent before its nested
  /// items; a parent's part holds them): a list's items, a table's cells. Empty for a node with neither.
  final List<List<({int start, int end})>> items;

  /// The part of [text] item [ordinal] of top-level node [i] covers, or null when there is none.
  ({int start, int end})? item(int i, int ordinal) =>
      i < items.length && ordinal >= 0 && ordinal < items[i].length
      ? items[i][ordinal]
      : null;

  /// The part of [text] the top-level node [i] covers.
  ({int start, int end}) block(int i) => (
    start: blocks[i],
    end: i + 1 < blocks.length ? blocks[i + 1] : text.length,
  );
}

/// Whether top-level node [n] is a list.
bool isListNode(md.Node n) =>
    n is md.Element && (n.tag == 'ul' || n.tag == 'ol');

/// Whether top-level node [n] is a table.
bool isTableNode(md.Node n) => n is md.Element && n.tag == 'table';

/// Whether the items of top-level node [n] (a list's, a table's cells), not the node, are the targets of a comment
/// by paragraph.
bool hasItems(md.Node n) => isListNode(n) || isTableNode(n);

/// What an item of top-level node [n] is: a table's cell, else a list item.
Set<String> _itemTags(md.Node n) =>
    isTableNode(n) ? const {'td', 'th'} : const {'li'};

/// The items under top-level node [n] ([_itemTags]), in document order: a parent before its nested items. The same
/// order [RenderedText.items] keeps, so an item's ordinal names both its widget and its part of the text.
List<md.Element> listItems(md.Node n) {
  final tags = _itemTags(n);
  final out = <md.Element>[];
  void walk(md.Node x) {
    if (x is! md.Element) return;
    if (tags.contains(x.tag)) out.add(x);
    x.children?.forEach(walk);
  }

  walk(n);
  return out;
}

// text.ts's BLOCKS; `mathblock` is a paragraph on the desktop, which shows `$$…$$` as text
const _blocks = {
  'p', 'li', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', //
  'tr', 'td', 'th', 'ul', 'ol', 'table', 'section', 'hr', 'br', 'mathblock',
};

// JavaScript's \s and the no-break space
final _ws = RegExp(r'[\s\u00a0\ufeff]');

/// marked unescapes a backslash before ASCII punctuation in the text around math, so `\,` reads `,` on the desktop
String _unescape(String tex) =>
    tex.replaceAllMapped(RegExp(r'''\\([!-/:-@\[-`{-~])'''), (m) => m[1]!);

/// The rendered text of [nodes] as the desktop builds it from its DOM. A mermaid block is skipped: the phone shows it
/// as a picture (the desktop's SVG labels are text there, so an anchor next to one is found again by its quote).
RenderedText renderedText(List<md.Node> nodes) {
  final runs = <TextRun>[];
  final b = StringBuffer();
  var len = 0;
  var last = ' '; // the last character written ('' before any)
  var pending = false;
  var any = false;

  void emit(String c) {
    b.write(c);
    len++;
    last = c;
    any = true;
  }

  void visitText(md.Node node, String data) {
    final run = TextRun(node, data);
    for (var i = 0; i < data.length; i++) {
      final c = data[i];
      if (_ws.hasMatch(c)) {
        run.map.add(len);
        if (!any || last == ' ') continue;
        if (run.start < 0) run.start = len;
        emit(' ');
        pending = false;
      } else {
        if (pending && any && last != ' ') emit(' ');
        pending = false;
        run.map.add(len);
        if (run.start < 0) run.start = len;
        emit(c);
      }
    }
    run.map.add(len);
    if (run.start < 0) run.start = len;
    runs.add(run);
  }

  var found = <({int start, int end})>[];
  var itemTags = const <String>{};
  void visit(md.Node n) {
    if (n is md.Text) return visitText(n, n.text);
    if (n is! md.Element) return;
    final tag = n.tag;
    if (tag == 'pre') {
      final code = n.children?.whereType<md.Element>().firstOrNull;
      if (code?.attributes['class'] == 'language-mermaid') return;
    }
    final block = _blocks.contains(tag);
    if (block) pending = true;
    // an item's part is registered at its start, so that a parent comes before its nested items
    final slot = itemTags.contains(tag) ? found.length : -1;
    final from = len;
    if (slot >= 0) found.add((start: from, end: from));
    if (tag == 'math') {
      visitText(n, '\$${_unescape(n.textContent)}\$');
    } else if (tag == 'mathblock') {
      visitText(n, '\$\$ ${_unescape(n.textContent)} \$\$');
    } else {
      for (final c in n.children ?? const <md.Node>[]) {
        visit(c);
      }
    }
    if (slot >= 0) found[slot] = (start: from, end: len);
    if (block) pending = true;
  }

  final blocks = <int>[];
  final items = <List<({int start, int end})>>[];
  for (final n in nodes) {
    blocks.add(len);
    found = [];
    itemTags = _itemTags(n);
    visit(n);
    items.add(found);
  }
  var text = b.toString();
  if (text.endsWith(' ')) text = text.substring(0, text.length - 1);
  final total = text.length;
  for (final r in runs) {
    if (r.start > total) r.start = total;
    for (var i = 0; i < r.map.length; i++) {
      if (r.map[i] > total) r.map[i] = total;
    }
  }
  int cut(int at) => at.clamp(0, total);
  return RenderedText(
    text,
    runs,
    [for (final at in blocks) cut(at)],
    [
      for (final list in items)
        [for (final r in list) (start: cut(r.start), end: cut(r.end))],
    ],
  );
}

/// Where a selection the phone made lies in [r]: its text (Flutter joins paragraphs its own way, so whitespace is
/// ignored when matching, and math, a picture on the phone, is skipped) found in the rendered text; of several
/// occurrences starting [within] the block the selection starts in, the one nearest [approx], the selection's offset
/// as Flutter counts it, which runs close to the rendered one inside a block.
({int start, int end})? locateSelection(
  RenderedText r,
  String selected,
  int? approx, {
  ({int start, int end})? within,
}) {
  final want = selected.replaceAll(_ws, '');
  if (want.isEmpty) return null;
  final math = <int>{};
  for (final run in r.runs) {
    if (run.node is md.Element) {
      for (var i = run.start; i < run.map.last; i++) {
        math.add(i);
      }
    }
  }
  final idx = <int>[]; // stripped index -> rendered index
  final b = StringBuffer();
  for (var i = 0; i < r.text.length; i++) {
    if (_ws.hasMatch(r.text[i]) || math.contains(i)) continue;
    idx.add(i);
    b.write(r.text[i]);
  }
  final hay = b.toString();
  ({int start, int end})? best;
  for (var k = hay.indexOf(want); k != -1; k = hay.indexOf(want, k + 1)) {
    final hit = (start: idx[k], end: idx[k + want.length - 1] + 1);
    if (within != null &&
        (hit.start < within.start || hit.start >= within.end)) {
      continue;
    }
    if (best == null ||
        (approx != null &&
            (hit.start - approx).abs() < (best.start - approx).abs())) {
      best = hit;
    }
  }
  return best;
}
