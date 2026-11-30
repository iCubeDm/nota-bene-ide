// An HTML page of the window in a WebView (issue 754): the desktop's own page code (assets/page/page.js, built from
// scripts/mobile-page.ts) cleans it, shows it at the phone's width and says what a tap means. The page's own scripts
// never run; the WebView goes nowhere but its asset, and reads nothing: the app hands it every file.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/services.dart' show rootBundle;
import 'package:flutter/widgets.dart';
import 'package:nb_protocol/nb_protocol.dart';
import 'package:webview_flutter/webview_flutter.dart';

/// What shows a page and reports its taps; a fake in tests.
abstract class PageEngine {
  /// The project files the page loads from beside it (images, stylesheets), each once.
  Future<List<String>> resources(String html, String baseDir);

  /// Shows the page, its resources from [inline] (path → `data:` URL; one missing is left out). With [canComment] a tap
  /// on a block, a picture or a drag in a diagram is reported; without, only links and comments' outlines.
  Future<void> show(
    String html,
    String baseDir,
    Map<String, String> inline,
    FileSource source,
    bool canComment,
  );

  /// The comments on the page to outline: `{id, anchor, n, sent}` each (the anchor as JSON).
  Future<void> marks(List<Map<String, Object?>> list);

  /// The tapped block's outline goes (its menu closed).
  Future<void> clearTarget();

  /// What the page says: `{t: 'tap' | 'image' | 'area' | 'mark' | 'link' | 'stale', ...}` (scripts/mobile-page.ts).
  Stream<Map<String, Object?>> get events;

  Widget get view;

  void dispose();
}

/// How a page screen gets its engine; tests replace it.
PageEngine Function() pageEngine = WebViewPageEngine.new;

class WebViewPageEngine implements PageEngine {
  WebViewPageEngine() {
    _c
      ..setJavaScriptMode(JavaScriptMode.unrestricted)
      ..addJavaScriptChannel('NbPage', onMessageReceived: (m) => _on(m.message))
      ..setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: (r) => r.url.startsWith('file:///android_asset/')
              ? NavigationDecision.navigate
              : NavigationDecision.prevent,
          onPageFinished: (_) async {
            if (_ready.isCompleted) return;
            try {
              await _c.runJavaScript(
                await rootBundle.loadString('assets/page/page.js'),
              );
              _ready.complete();
            } on Object catch (e) {
              _ready.completeError(e);
            }
          },
        ),
      )
      ..loadFlutterAsset('assets/page/page.html');
  }

  final _c = WebViewController();
  final _ready = Completer<void>();
  final _events = StreamController<Map<String, Object?>>.broadcast();
  Completer<List<String>>? _resources;

  void _on(String msg) {
    final j = jsonDecode(msg) as Map<String, Object?>;
    if (j['t'] == 'resources') {
      _resources?.complete([for (final p in j['paths'] as List) p as String]);
      _resources = null;
    } else {
      _events.add(j);
    }
  }

  Future<void> _run(String js) async {
    await _ready.future.timeout(const Duration(seconds: 20));
    await _c.runJavaScript(js);
  }

  @override
  Future<List<String>> resources(String html, String baseDir) async {
    final out = _resources = Completer<List<String>>();
    await _run(
      "NbPage.postMessage(JSON.stringify({t: 'resources', paths: nbPage.resources(${jsonEncode(html)}, ${jsonEncode(baseDir)})}))",
    );
    return out.future.timeout(const Duration(seconds: 20));
  }

  @override
  Future<void> show(
    String html,
    String baseDir,
    Map<String, String> inline,
    FileSource source,
    bool canComment,
  ) => _run(
    'nbPage.show(${jsonEncode(html)}, ${jsonEncode(baseDir)}, ${jsonEncode(inline)}, ${jsonEncode(source.toJson())}, $canComment)',
  );

  @override
  Future<void> marks(List<Map<String, Object?>> list) =>
      _run('nbPage.marks(${jsonEncode(list)})');

  @override
  Future<void> clearTarget() => _run('nbPage.clearTarget()');

  @override
  Stream<Map<String, Object?>> get events => _events.stream;

  @override
  Widget get view => WebViewWidget(controller: _c);

  @override
  void dispose() => _events.close();
}
