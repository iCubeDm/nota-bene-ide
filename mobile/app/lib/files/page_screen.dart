// An HTML file of the window, opened over the chat as the page (issue 754): read through the window's `/file` with the
// pictures and stylesheets beside it, shown by the desktop's own page code in a WebView (page_engine.dart) at the
// phone's width. Source shows its text. On a host that takes them it is commented as the desktop's Mark does: a tap on
// a block (or a diagram's shape) offers the labels, Comment and Copy, as a paragraph of a reply does; a picture of the
// project opens in the image markup; a long press and a drag in a diagram comments on an area. The page's comments are
// outlined; a tap on one opens it.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:nb_protocol/nb_protocol.dart';
import 'package:url_launcher/url_launcher.dart';

import '../chat/files.dart' show openFile;
import '../chat/window_tab.dart';
import '../comments/comment_sheet.dart';
import '../comments/comments.dart' show pageQuote, quoteOf;
import '../comments/strings.g.dart';
import '../comments/target_menu.dart';
import '../l10n/app_localizations.dart';
import '../media/fetch.dart' show imageMaxBytes;
import '../usage/format.dart' show byteSize;
import 'image_screen.dart';
import 'page_engine.dart';
import 'repository.dart' show fileMaxBytes;
import 'text_file_screen.dart';

enum _Fail { notFound, outside, tooLarge, unreadable }

/// at most this many of a page's files are read at once
const _reads = 4;

/// What a page's pictures and stylesheets may weigh together (each goes to the WebView as base64 in one call): those
/// past it are left out, as a missing one is. Tests lower it.
int pageInlineBytes = imageMaxBytes;

const _mime = {
  'png': 'image/png',
  'jpg': 'image/jpeg',
  'jpeg': 'image/jpeg',
  'gif': 'image/gif',
  'webp': 'image/webp',
  'bmp': 'image/bmp',
  'avif': 'image/avif',
  'svg': 'image/svg+xml',
  'ico': 'image/x-icon',
  'css': 'text/css',
};

String _mimeOf(String path) =>
    _mime[path.split('.').last.toLowerCase()] ?? 'application/octet-stream';

class PageScreen extends StatefulWidget {
  const PageScreen({super.key, required this.tab, required this.path});

  final WindowTab tab;

  /// relative to the window's root
  final String path;

  @override
  State<PageScreen> createState() => _PageScreenState();
}

class _PageScreenState extends State<PageScreen> {
  final PageEngine _engine = pageEngine();
  StreamSubscription<Map<String, Object?>>? _events;
  _Fail? _fail;
  var _shown = false;

  /// the tapped block, its place on the page and its text, while its menu is open
  ({PageAnchor anchor, String quote, Rect rect})? _target;

  String get _base => widget.path.contains('/')
      ? widget.path.substring(0, widget.path.lastIndexOf('/'))
      : '';

  @override
  void initState() {
    super.initState();
    _events = _engine.events.listen(_on);
    _load();
  }

  @override
  void dispose() {
    if (_shown) widget.tab.comments.removeListener(_marks);
    _events?.cancel();
    _engine.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    final repo = widget.tab.repository;
    String? html;
    _Fail? fail;
    try {
      final r = await repo.get(
        '/file?path=${Uri.encodeQueryComponent(widget.path)}',
      );
      fail = switch (r.status) {
        200 when r.body.length > fileMaxBytes => _Fail.tooLarge,
        200 => null,
        404 => _Fail.notFound,
        403 => _Fail.outside,
        _ => _Fail.unreadable,
      };
      if (fail == null) html = utf8.decode(r.body, allowMalformed: true);
    } on Object {
      fail = _Fail.unreadable;
    }
    if (!mounted) return;
    if (html == null) return setState(() => _fail = fail);
    final inline = <String, String>{};
    var left = pageInlineBytes;
    try {
      final todo = (await _engine.resources(html, _base)).reversed.toList();
      Future<void> worker() async {
        while (todo.isNotEmpty) {
          final p = todo.removeLast();
          try {
            final r = await repo.get(
              '/file?path=${Uri.encodeQueryComponent(p)}',
            );
            // one that cannot be read, or past the budget, is left out: the page shows without it
            if (r.status == 200 && r.body.length <= left) {
              left -= r.body.length;
              inline[p] = 'data:${_mimeOf(p)};base64,${base64Encode(r.body)}';
            }
          } on Object {
            // left out
          }
        }
      }

      await Future.wait([for (var i = 0; i < _reads; i++) worker()]);
      if (!mounted) return;
      await _engine.show(
        html,
        _base,
        inline,
        FileSource(kind: 'file', path: widget.path),
        widget.tab.connection.has(Feature.pageMedia),
      );
    } on Object {
      // the WebView did not take it (no page code, a timeout)
      if (mounted) setState(() => _fail = _Fail.unreadable);
      return;
    }
    if (!mounted) return;
    setState(() => _shown = true);
    widget.tab.comments.addListener(_marks);
    _marks();
  }

  /// The page's comments to outline, numbered as the strip numbers them.
  void _marks() {
    final strip = widget.tab.comments.sendable;
    _engine.marks([
      for (final c in widget.tab.comments.forPage(widget.path))
        {
          'id': c.id,
          'anchor': c.anchor.toJson(),
          'n': strip.indexWhere((x) => x.id == c.id) + 1,
          'sent': c.status == CommentStatus.sent,
        },
    ]);
  }

  static Rect _rect(Object? r) {
    final m = (r as Map).cast<String, Object?>();
    num n(String k) => m[k] as num;
    return Rect.fromLTWH(
      n('x').toDouble(),
      n('y').toDouble(),
      n('w').toDouble(),
      n('h').toDouble(),
    );
  }

  String get _lang => Localizations.localeOf(context).languageCode;

  void _clear() {
    if (_target == null) return;
    setState(() => _target = null);
    _engine.clearTarget();
  }

  void _add(Anchor a, SheetSave res) => widget.tab.comments.add(
    a,
    res.text,
    res.label,
    voice: res.voice,
    images: res.imageIds,
  );

  /// A label on the tapped block; the same label again on it takes it back, as on a paragraph of a reply.
  void _label(QuickLabel l) {
    final t = _target;
    _clear();
    if (t == null) return;
    final again = widget.tab.comments.pending
        .where(
          (c) =>
              c.label == l.id &&
              c.text.isEmpty &&
              (c.voice ?? const []).isEmpty &&
              switch (c.anchor) {
                PageAnchor(:final source, :final selector, box: null) =>
                  source.path == widget.path && selector == t.anchor.selector,
                _ => false,
              },
        )
        .firstOrNull;
    if (again == null) {
      widget.tab.comments.add(t.anchor, '', l.id);
    } else {
      widget.tab.comments.remove(again.id);
    }
  }

  Future<void> _comment(PageAnchor a) async {
    _clear();
    final res = await showCommentSheet(
      context,
      quote: pageQuote(a, _lang),
      tab: widget.tab,
    );
    if (res is SheetSave) _add(a, res);
  }

  void _copy() {
    final t = _target;
    _clear();
    if (t == null) return;
    Clipboard.setData(ClipboardData(text: t.quote));
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(AppLocalizations.of(context).paragraphCopied)),
    );
  }

  /// A tap on a comment's outline: its sheet, to edit or delete it (a sent one stays as it went).
  Future<void> _edit(String id) async {
    final c = widget.tab.comments.all.where((c) => c.id == id).firstOrNull;
    if (c == null || c.status == CommentStatus.sent) return;
    final res = await showCommentSheet(
      context,
      quote: quoteOf(c, _lang),
      editing: c,
      tab: widget.tab,
    );
    switch (res) {
      case SheetSave(:final text, :final label, :final voice, :final images):
        widget.tab.comments.edit(id, text, label, voice: voice, images: images);
      case SheetDelete():
        widget.tab.comments.remove(id);
      case null:
    }
  }

  void _on(Map<String, Object?> e) {
    if (!mounted) return;
    switch (e) {
      case {'t': 'link', 'path': final String path}:
        openFile(context, widget.tab, path);
      case {'t': 'link', 'url': final String url}:
        launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
      case {'t': 'tap', 'anchor': final Map a, 'quote': final String q}:
        setState(
          () => _target = (
            anchor: PageAnchor.fromJson(a.cast()),
            quote: q,
            rect: _rect(e['rect']),
          ),
        );
      case {'t': 'image', 'path': final String path, 'page': final Map page}:
        _clear();
        Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => ImageScreen(
              tab: widget.tab,
              path: path,
              page: MediaPage.fromJson(page.cast()),
            ),
          ),
        );
      case {'t': 'area', 'anchor': final Map a}:
        _comment(PageAnchor.fromJson(a.cast()));
      case {'t': 'mark', 'id': final String id}:
        _clear();
        _edit(id);
    }
  }

  String _failText(AppLocalizations t, _Fail f) => switch (f) {
    _Fail.notFound => t.fileNotFound,
    _Fail.outside => t.fileOutside,
    _Fail.tooLarge => t.fileTooLarge(
      byteSize(fileMaxBytes, Localizations.localeOf(context).languageCode),
    ),
    _Fail.unreadable => t.fileUnreadable,
  };

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final fail = _fail;
    return Scaffold(
      appBar: AppBar(
        title: Text(widget.path.split('/').last),
        actions: [
          IconButton(
            icon: const Icon(Icons.code),
            tooltip: webString(WebKey.sourceView, t.localeName),
            onPressed: () => Navigator.of(context).push(
              MaterialPageRoute<void>(
                builder: (_) =>
                    TextFileScreen(tab: widget.tab, path: widget.path),
              ),
            ),
          ),
        ],
      ),
      body: fail != null
          ? Center(
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Text(_failText(t, fail), textAlign: TextAlign.center),
              ),
            )
          : LayoutBuilder(
              builder: (context, box) {
                final target = _target;
                return Stack(
                  children: [
                    Positioned.fill(child: _engine.view),
                    if (!_shown)
                      const Center(child: CircularProgressIndicator()),
                    if (target != null)
                      Positioned.fill(
                        child: TargetMenu(
                          target: target.rect,
                          bounds: Offset.zero & box.biggest,
                          onOutside: _clear,
                          onLabel: _label,
                          onComment: () => _comment(target.anchor),
                          onCopy: _copy,
                        ),
                      ),
                  ],
                );
              },
            ),
    );
  }
}
