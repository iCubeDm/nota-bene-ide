import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:nb_app/chat/chat_route.dart';
import 'package:nb_app/chat/mermaid.dart';
import 'package:nb_app/chat/window_tab.dart';
import 'package:nb_app/hosts/host_link.dart';
import 'package:nb_app/sdk.dart';
import 'package:nb_app/main.dart';
import 'package:nb_app/store/hosts.dart';
import 'package:nb_app/notify/visible.dart';
import 'package:nb_app/store/sizes.dart';
import 'package:nb_app/store/vault.dart';
import 'package:nb_app/store/voice_lang.dart';
import 'package:nb_channel/nb_channel.dart';

import 'fakes.dart';
import 'mermaid_fake.dart';
import 'voice_fakes.dart';

/// A chat on a fake host: [ch] plays the window, [tab] is the phone's tab of it.
class Rig {
  late FakeChannel ch;
  late HostLink link;
  WindowTab? tab;

  /// The app's stores, in memory: each [open] starts with empty ones unless it keeps them.
  AppStores? stores;

  /// The Settings choice of the voice language; none follows the app's.
  VoiceLang? voiceLang;

  /// Text and interface size; the phone's own without them.
  Sizes? sizes;

  Future<void> open(
    WidgetTester t, {
    List<Map<String, Object?>> events = const [],
    Map<String, Object?>? hello,
    AppVisible? visible,
    HostWindow? win,
    // the window the chat was opened on, when its agent matters
    HostWindow? chat,
    // the windows beside it, and where the chat goes for one
    List<HostWindow> others = const [],
    void Function(HostWindow w)? onOpen,
    // the host's protocol, as its list names it
    num? protocol,
    // false when something on screen animates for good (a pulsing dot)
    bool settle = true,
    // the same app run: the voice outboxes and comment queues keep what they have ([stores], when the test put them)
    bool keepStore = false,
    // false: the window said hello and has not replayed yet (the tab is still connecting)
    bool replay = true,
    // false: the window has said nothing yet; the test sends the first events itself (the server's order: replay,
    // comments, hello)
    bool greet = true,
  }) async {
    final stores = this.stores = keepStore
        ? this.stores ?? await memoryStores()
        : await memoryStores();
    final f = FakeFactory();
    ch = FakeChannel([win ?? window(4791, '/home/u/notes'), ...others])
      ..protocol = protocol;
    f.results.add(ch);
    link = HostLink(
      PairedHost(
        id: b64u(List.filled(32, 1)),
        relay: Uri.parse('wss://r.example'),
        label: 'h',
        pairedAt: DateTime(2026),
      ),
      f.factory,
      await Identity.load(MemoryVault()),
      sleep: (_) => Completer<void>().future,
    )..start();
    await t.pump();
    await t.pumpWidget(
      NbApp(
        voiceLang: voiceLang,
        sizes: sizes,
        home: MermaidScope(
          renderer: FakeMermaid(),
          child: ChatRoute(
            link: link,
            window: chat ?? window(4791, '/home/u/notes'),
            onOpen: onOpen,
            stores: stores,
            visible: visible,
            onTab: (x) => tab = x,
            retry: (_) async {},
          ),
        ),
      ),
    );
    await t.pump();
    if (greet) {
      event(hello ?? {'kind': 'hello', 'protocol': 41, 'capabilities': caps()});
      if (replay) event({'kind': 'replay', 'events': events});
    }
    if (settle) {
      await t.pumpAndSettle();
    } else {
      await t.pump(const Duration(milliseconds: 100));
    }
  }

  static Map<String, Object?> caps({
    bool compact = true,
    bool models = true,
    bool usage = true,
    bool clear = true,
    List<String> modes = const ['default'],
    String? provider,
    String? dictation,
  }) => {
    'provider': ?provider,
    'dictation': ?dictation,
    'compact': compact,
    'clear': clear,
    'modes': modes,
    'usage': usage,
    'fileSuggestions': true,
    'fork': false,
    'idleCompact': true,
    'models': models,
  };

  /// Opens the context sheet through the ring, which shows once the window reported its context ([stats] is the stats
  /// event to report; a small context by default).
  Future<void> openContextSheet(
    WidgetTester t, {
    Map<String, Object?>? stats,
  }) async {
    event(
      stats ??
          {
            'kind': 'stats',
            'stats': {
              'context': {'used': 1000, 'max': 200000, 'pct': 0.5},
            },
          },
    );
    await t.pumpAndSettle();
    await t.tap(find.byKey(const ValueKey('context-ring')));
    await t.pumpAndSettle();
  }

  void event(Map<String, Object?> e) => ch.event(ch.lastWsId, e);

  /// What the phone sent on the window's socket, but its draft writes and presence ([drafts], `looking`).
  List<Map<String, Object?>> get sent => [
    for (final m in ch.sentOn(ch.lastWsId))
      if (m['type'] != 'draft' && m['type'] != 'looking') m,
  ];

  /// The draft writes the phone sent on the window's socket.
  List<Map<String, Object?>> get drafts => [
    for (final m in ch.sentOn(ch.lastWsId))
      if (m['type'] == 'draft') m,
  ];

  /// The comments as the tab shows them: the window's set with the ops sent since folded over it.
  List<Map<String, Object?>> get comments => [
    for (final c in tab!.comments.all) c.toJson(),
  ];

  void dispose() => link.dispose();
}

Map<String, Object?> agent(Map<String, Object?> e) => {
  'kind': 'agent',
  'e': e,
  'ts': 1,
};

Finder textIn(String s) => find.textContaining(s);

extension Pumps on WidgetTester {
  Future<void> enter(String text) async {
    await enterText(find.byType(TextField), text);
    await pump();
    // the mic and Send swap with a short animation: the old one must be gone before a tap
    await pump(const Duration(milliseconds: 200));
  }

  Future<void> tapText(String s) async {
    await tap(find.text(s));
    await pumpAndSettle();
  }
}

Widget unused() => const SizedBox();
