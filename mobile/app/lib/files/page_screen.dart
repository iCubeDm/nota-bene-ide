// An HTML file of the window, opened over the chat as the page (issue 754): read through the window's `/file` with the
// pictures and stylesheets beside it, shown by the desktop's own page code in a WebView (page_engine.dart) at the
// phone's width. Source shows its text.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:nb_protocol/nb_protocol.dart';
import 'package:url_launcher/url_launcher.dart';

import '../chat/files.dart' show openFile;
import '../chat/window_tab.dart';
import '../l10n/app_localizations.dart';
import '../media/fetch.dart' show imageMaxBytes;
import '../usage/format.dart' show byteSize;
import 'page_engine.dart';
import 'repository.dart' show fileMaxBytes;
import 'text_file_screen.dart';

enum _Fail { notFound, outside, tooLarge, unreadable }

/// at most this many of a page's files are read at once
const _reads = 4;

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
    final todo = [...await _engine.resources(html, _base)];
    Future<void> worker() async {
      while (todo.isNotEmpty) {
        final p = todo.removeLast();
        try {
          final r = await repo.get('/file?path=${Uri.encodeQueryComponent(p)}');
          // one that cannot be read is left out: the page shows without it
          if (r.status == 200 && r.body.length <= imageMaxBytes) {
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
  }

  void _on(Map<String, Object?> e) {
    if (!mounted) return;
    switch (e) {
      case {'t': 'link', 'path': final String path}:
        openFile(context, widget.tab, path);
      case {'t': 'link', 'url': final String url}:
        launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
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
            tooltip: t.pageSource,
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
          : _engine.view,
    );
  }
}
