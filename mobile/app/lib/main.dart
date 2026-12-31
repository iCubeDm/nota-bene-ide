import 'dart:async';
import 'dart:ffi' show Abi;
import 'dart:ui' show PlatformDispatcher;

import 'package:flutter/material.dart';
import 'package:intl/date_symbol_data_local.dart';
import 'package:nb_channel/nb_channel.dart' show HostWindowKey;

import 'chat/chat_route.dart';
import 'chat/mermaid.dart';
import 'home.dart';
import 'hosts/host_link.dart';
import 'hosts/hosts_screen.dart';
import 'hosts/link_life.dart';
import 'l10n/app_localizations.dart';
import 'comments/strings.g.dart';
import 'l10n/locale.dart';
import 'lock/lock.dart';
import 'notify/background.dart';
import 'notify/platform.dart';
import 'notify/visible.dart';
import 'pairing/pair_flow.dart';
import 'pairing/scan_screen.dart';
import 'sdk.dart';
import 'settings_screen.dart';
import 'store/hosts.dart' show Identity;
import 'store/lang_choice.dart';
import 'store/sizes.dart';
import 'store/storage.dart';
import 'store/voice_lang.dart';
import 'store/theme_choice.dart';
import 'store/vault.dart';
import 'theme.dart';
import 'ui/focus_across_away.dart';
import 'update/updates.dart';
import 'voice/player.dart' show VoicePlayer;

// Android's worker starts an engine at it by name; Flutter compiles only what main.dart reaches
export 'notify/headless.dart' show backgroundCheck;

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  // the usage dates are written in the app's language
  await initializeDateFormatting();
  // read before the first frame, so the app opens in the chosen theme
  final themes = await ThemeChoice.load(SecureVault());
  // and in the chosen language
  final langs = await LangChoice.load(SecureVault());
  // the language speech is transcribed in
  final voiceLang = await VoiceLang.load(SecureVault());
  // the text and interface sizes
  final sizes = await Sizes.load(SecureVault());
  // one hidden WebView for every diagram of the app, kept above the Navigator with the lock
  final mermaid = CachedMermaid(WebViewMermaid());
  runApp(
    NbApp(
      themes: themes,
      langs: langs,
      voiceLang: voiceLang,
      sizes: sizes,
      home: AppRoot(
        themes: themes,
        langs: langs,
        voiceLang: voiceLang,
        sizes: sizes,
      ),
      lock: (nav) => LockGate(
        authenticator: DeviceAuthenticator(),
        child: MermaidScope(renderer: mermaid, child: nav),
      ),
    ),
  );
}

/// Loads the phone key and the pairings, then the start screen.
class AppRoot extends StatefulWidget {
  const AppRoot({
    super.key,
    required this.themes,
    required this.langs,
    required this.voiceLang,
    required this.sizes,
  });

  final ThemeChoice themes;
  final LangChoice langs;
  final VoiceLang voiceLang;
  final Sizes sizes;

  @override
  State<AppRoot> createState() => _AppRootState();
}

class _AppRootState extends State<AppRoot> {
  final _visible = AppVisible();
  final _platform = ChannelBackground();

  /// The published APKs are arm64 and numbered; any other build has no update.
  late final Updates? _updates = switch (int.tryParse(
    const String.fromEnvironment('NB_BUILD'),
  )) {
    final build? when Abi.current() == Abi.androidArm64 => Updates(
      build: build,
      visible: _visible,
    ),
    _ => null,
  };

  /// The chats to go to: a tapped notification's (the one that started the app first), a session's opened beside. Kept until the
  /// start screen listens (a launch is known before it is built).
  final _opened = StreamController<ChatPlace>();
  late final Future<Sdk> _load = () async {
    final v = SecureVault();
    final id = await Identity.load(v);
    final stores = await AppStores.load(
      Storage(v, DiskFiles()),
      sounds: VoicePlayer.shared,
    );
    final AppStores(:hosts, :notified) = stores;
    final links = Links(hosts, connectChannel, id);
    hosts.addListener(() => notified.prune({for (final h in hosts.all) h.id}));
    final life = LinkLife(links, _visible);
    final background = Background(
      links: links,
      life: life,
      notified: notified,
      visible: _visible,
      platform: _platform,
      strings: () => lookupAppLocalizations(
        widget.langs.locale ??
            resolveLocale(PlatformDispatcher.instance.locales),
      ),
      explain: _explain,
      enabled: stores.notify.on,
    );
    _platform.opened.listen(_opened.add);
    unawaited(
      _platform.takeLaunch().then((p) {
        if (p != null) _opened.add(p);
      }),
    );
    return Sdk(
      stores: stores,
      links: links,
      life: life,
      id: id,
      background: background,
    );
  }();

  /// Why notifications are wanted, before Android's own question; true to go on to it.
  Future<bool> _explain() async {
    if (!mounted) return false;
    final t = AppLocalizations.of(context);
    final yes = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        content: Text(t.notifyAsk),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(context).pop(false),
            child: Text(t.notifyAskLater),
          ),
          FilledButton(
            onPressed: () => Navigator.of(context).pop(true),
            child: Text(webString(WebKey.allow, t.localeName)),
          ),
        ],
      ),
    );
    return yes == true;
  }

  @override
  void dispose() {
    _load.then((d) {
      d.background.dispose();
      d.life.dispose();
      d.links.dispose();
    }, onError: (Object _) {});
    _updates?.dispose();
    _visible.dispose();
    unawaited(_opened.close());
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: _load,
    builder: (context, snap) {
      if (snap.hasError) {
        return Scaffold(
          body: Center(
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Text(
                AppLocalizations.of(context).storeUnreadable,
                textAlign: TextAlign.center,
              ),
            ),
          ),
        );
      }
      final d = snap.data;
      if (d == null) {
        return const Scaffold(body: Center(child: CircularProgressIndicator()));
      }
      void pair() => Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => PairScreen(
            flow: PairFlow(
              connectChannel,
              d.id,
              d.stores.hosts,
              pause: d.links.pauseHost,
              resume: d.links.resumeHost,
            ),
          ),
        ),
      );
      return Home(
        hosts: d.stores.hosts,
        unread: d.stores.unread,
        icons: d.stores.icons,
        folds: d.stores.folds,
        updates: _updates,
        links: d.links,
        onPair: pair,
        opened: _opened.stream,
        onSettings: () => Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => SettingsScreen(
              identity: d.id,
              hosts: d.stores.hosts,
              themes: widget.themes,
              langs: widget.langs,
              voiceLang: widget.voiceLang,
              sizes: widget.sizes,
              notify: NotifySettings(
                choice: d.stores.notify,
                platform: _platform,
                apply: d.background.setEnabled,
              ),
              updates: _updates,
              onPair: pair,
            ),
          ),
        ),
        chat: (hostId, w) {
          final link = d.links.of(hostId);
          return link == null
              ? Scaffold(appBar: AppBar(title: Text(folderOf(w.root))))
              : ChatRoute(
                  link: link,
                  window: w,
                  stores: d.stores,
                  links: d.links,
                  visible: _visible,
                  onOpen: (w) => _opened.add((hostId: hostId, window: w.key)),
                );
        },
      );
    },
  );
}

class NbApp extends StatelessWidget {
  const NbApp({
    super.key,
    this.home,
    this.lock,
    this.themes,
    this.langs,
    this.voiceLang,
    this.sizes,
  });

  final Widget? home;

  /// Text and interface size; the phone's own without one.
  final Sizes? sizes;

  /// The phone's theme choice; Darcula without one (tests).
  final ThemeChoice? themes;

  /// The language picked in Settings; the phone's without one.
  final LangChoice? langs;

  /// The language voice is transcribed in; the app's without one.
  final VoiceLang? voiceLang;

  /// Wraps the whole Navigator (every route), when given.
  final Widget Function(Widget navigator)? lock;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([?themes, ?langs]),
    builder: (_, _) => _app(themes?.theme ?? NbTheme.darcula),
  );

  Widget _app(NbTheme theme) => MaterialApp(
    onGenerateTitle: (c) => AppLocalizations.of(c).appTitle,
    theme: theme.data,
    localizationsDelegates: AppLocalizations.localizationsDelegates,
    supportedLocales: AppLocalizations.supportedLocales,
    locale: langs?.locale,
    localeListResolutionCallback: (preferred, _) => resolveLocale(preferred),
    home: home ?? const Scaffold(),
    builder: (context, nav) {
      final child = nav ?? const SizedBox.shrink();
      return FocusAcrossAway(
        child: VoiceLangScope(
          choice: voiceLang,
          child: SizesScope(
            sizes: sizes,
            child: lock == null ? child : lock!(child),
          ),
        ),
      );
    },
  );
}
