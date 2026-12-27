// The chat as three panes in a row, like the desktop's file tree and comments beside the chat: Files <- Chat ->
// Comments, Chat in the middle and shown first. A narrow screen shows one at a time under the floating header, with a
// pill of tabs like Telegram's chat folders (the current one slides with the swipe) and a horizontal swipe across
// the screen to change; a wide one (landscape, a tablet) stands the three side by side. A short one (a phone on its
// side) has the tabs in the header's row and slides the header away toward older messages. Back on Files goes up a
// folder first, then, like back on Comments, returns to the chat.
import 'package:flutter/foundation.dart' show ValueListenable;
import 'package:flutter/material.dart';
import 'package:flutter/services.dart'
    show SystemChrome, SystemUiMode, SystemUiOverlay;

import '../comments/comments.dart' show Comments;
import '../comments/strings.g.dart' show WebKey, modeLabel, webString;
import '../l10n/app_localizations.dart';
import '../ui/motion.dart';
import '../ui/blur_band.dart';
import '../ui/folder_tabs.dart';
import '../voice/recorder.dart' show Microphone;
import 'chat_header.dart' show StateLine;
import 'session_state.dart' show sessionActive;
import 'window_tab.dart';

enum Pane { files, chat, comments }

/// Switches the panes from outside the shell (a comment that points into the chat).
class PanesController {
  void Function(Pane)? _show;
  void show(Pane p) => _show?.call(p);
}

/// How many pages the Files pane has pushed over its first; its navigator's observer keeps it.
class PaneDepth extends NavigatorObserver implements ValueListenable<int> {
  final _depth = ValueNotifier<int>(0);
  @override
  int get value => _depth.value;
  @override
  void addListener(VoidCallback listener) => _depth.addListener(listener);
  @override
  void removeListener(VoidCallback listener) => _depth.removeListener(listener);

  void _set(int n) {
    // never while the framework is building or laying out
    if (_depth.value != n) _depth.value = n;
  }

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) {
    if (previousRoute != null) _set(_depth.value + 1);
  }

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) =>
      _set((_depth.value - 1).clamp(0, 1 << 30));

  @override
  void didRemove(Route<dynamic> route, Route<dynamic>? previousRoute) =>
      _set((_depth.value - 1).clamp(0, 1 << 30));

  void dispose() => _depth.dispose();
}

/// Keeps a pane's state when the PageView scrolls it away.
class _Kept extends StatefulWidget {
  const _Kept({super.key, required this.child});
  final Widget child;

  @override
  State<_Kept> createState() => _KeptState();
}

class _KeptState extends State<_Kept> with AutomaticKeepAliveClientMixin {
  @override
  bool get wantKeepAlive => true;

  @override
  Widget build(BuildContext context) {
    super.build(context);
    return widget.child;
  }
}

/// From this width the three panes stand side by side.
const widePanes = 840.0;

/// A phone on its side, not a tablet: lying and under 500 dp high. The chrome gives its room to the feed.
bool shortScreen(BuildContext context) {
  final s = MediaQuery.sizeOf(context);
  return s.height < 500 && s.width > s.height;
}

class ChatPanes extends StatefulWidget {
  const ChatPanes({
    super.key,
    required this.tab,
    required this.controller,
    required this.header,
    required this.chat,
    required this.files,
    required this.comments,
    required this.filesNavigator,
    this.depth,
  });
  final WindowTab tab;
  final PanesController controller;

  /// The floating header (narrow: above the panes).
  final Widget header;

  /// The chat; `wide` puts the header inside it and `top` is the room to keep clear above the feed (the strip).
  final Widget Function(bool wide, double top) chat;
  final Widget Function(double top) files;
  final Widget Function(double top) comments;

  /// The Files pane's own navigator: back goes up a folder before it leaves the pane.
  final GlobalKey<NavigatorState> filesNavigator;

  /// Told how deep the Files navigator is, so wide mode knows whether back goes up a folder.
  final PaneDepth? depth;

  @override
  State<ChatPanes> createState() => _ChatPanesState();
}

class _ChatPanesState extends State<ChatPanes> with WidgetsBindingObserver {
  // the page is never restored from storage: a layout change starts at the chat, as `_current` says
  final _page = PageController(initialPage: 1, keepPage: false);
  Pane _current = Pane.chat;

  /// A short screen's header slid away: the feed went toward older messages.
  bool _away = false;

  /// The status bar is hidden for a short screen.
  bool _bare = false;

  /// The keyboard is up (the Scaffold takes it out of the panes' MediaQuery, so the view says).
  bool _keyboard = false;

  // one key per pane, so each keeps its state when the screen turns across the wide width and the panes move between
  // the row and the pages
  final _filesKey = GlobalKey(debugLabel: 'files pane');
  final _chatKey = GlobalKey(debugLabel: 'chat pane');
  final _commentsKey = GlobalKey(debugLabel: 'comments pane');

  /// The height of the strip of tabs.
  static const stripHeight = 40.0;

  /// The floating header with its margins (8 + 40 + 8), under which the strip sits.
  static const headerBox = 56.0;

  @override
  void initState() {
    super.initState();
    widget.controller._show = _show;
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeMetrics() {
    final up = View.of(context).viewInsets.bottom > 0;
    if (up != _keyboard) setState(() => _keyboard = up);
  }

  @override
  void didUpdateWidget(ChatPanes old) {
    super.didUpdateWidget(old);
    widget.controller._show = _show;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // a short screen gives the status bar's room to the chat; a swipe from the edge brings it back
    final short = shortScreen(context);
    if (short != _bare) {
      _statusBar(hidden: short);
      _away = false;
    }
    _keyboard = View.of(context).viewInsets.bottom > 0;
  }

  void _statusBar({required bool hidden}) {
    _bare = hidden;
    SystemChrome.setEnabledSystemUIMode(
      SystemUiMode.manual,
      overlays: hidden
          ? const [SystemUiOverlay.bottom]
          : SystemUiOverlay.values,
    );
  }

  /// The chat's feed scrolled on a short screen: toward older messages the header slides away, toward the newest it
  /// comes back, as a browser's address bar does.
  bool _scrolled(ScrollUpdateNotification n) {
    final d = n.scrollDelta ?? 0;
    // the feed alone: not the pages' swipe, another pane's list or a block scrolling inside a message
    if (_current == Pane.chat &&
        n.depth == 1 &&
        n.metrics.axis == Axis.vertical &&
        d != 0 &&
        _away != d > 0 &&
        _bare) {
      setState(() => _away = d > 0);
    }
    return false;
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    if (_bare) _statusBar(hidden: false);
    if (widget.controller._show == _show) widget.controller._show = null;
    _page.dispose();
    super.dispose();
  }

  void _show(Pane p) {
    // side by side there is nothing to switch to
    if (!_page.hasClients) return;
    // a recording is never left behind unasked: it is finished or deleted in the chat first
    if (p != Pane.chat && Microphone.owner.value != null) {
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(
          SnackBar(
            content: Text(AppLocalizations.of(context).voiceFinishFirst),
          ),
        );
      return;
    }
    if (still(context)) {
      _page.jumpToPage(p.index);
    } else {
      _page.animateToPage(
        p.index,
        duration: const Duration(milliseconds: 250),
        curve: Curves.easeOutCubic,
      );
    }
    setState(() => _current = p);
  }

  /// Back: a folder up in Files, then to the chat.
  void _back() {
    if (_current == Pane.files) {
      final nav = widget.filesNavigator.currentState;
      if (nav != null && nav.canPop()) {
        nav.pop();
        return;
      }
    }
    _show(Pane.chat);
  }

  @override
  Widget build(BuildContext context) {
    final wide = MediaQuery.sizeOf(context).width >= widePanes;
    if (wide) {
      // the narrow layout starts at the chat again
      _current = Pane.chat;
      final top = MediaQuery.paddingOf(context).top;
      final row = Row(
        children: [
          Expanded(
            flex: 3,
            child: _Kept(key: _filesKey, child: widget.files(top)),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            flex: 5,
            child: _Kept(key: _chatKey, child: widget.chat(true, 0)),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            flex: 3,
            // no floating header here: the status bar's room is the pane's, not a list padding
            child: _Kept(
              key: _commentsKey,
              child: Padding(
                padding: EdgeInsets.only(top: top),
                child: widget.comments(0),
              ),
            ),
          ),
        ],
      );
      final depth = widget.depth;
      if (depth == null) return row;
      // back goes up a folder in Files before it leaves the chat
      return ValueListenableBuilder<int>(
        valueListenable: depth,
        builder: (context, deep, child) => PopScope(
          canPop: deep == 0,
          onPopInvokedWithResult: (didPop, _) {
            if (!didPop) widget.filesNavigator.currentState?.maybePop();
          },
          child: child!,
        ),
        child: row,
      );
    }
    final top = MediaQuery.paddingOf(context).top;
    final short = shortScreen(context);
    // the header floats (8 + 40 + 8), the strip under it; on a short screen the strip is in the header's row
    final band = short ? headerBox : headerBox + stripHeight;
    final cover = top + band;
    // with the keyboard up a short screen keeps its height for the field and the feed
    final hidden = short && _current == Pane.chat && (_away || _keyboard);
    final strip = PaneStrip(
      page: _page,
      pending: widget.tab.comments,
      tab: widget.tab,
      onTap: _show,
    );
    return PopScope(
      canPop: _current == Pane.chat,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop) _back();
      },
      child: BackdropGroup(
        child: Stack(
          children: [
            Positioned.fill(
              child: NotificationListener<ScrollUpdateNotification>(
                onNotification: _scrolled,
                child: ValueListenableBuilder<Object?>(
                  valueListenable: Microphone.owner,
                  builder: (context, owner, _) => PageView(
                    controller: _page,
                    // a finger sliding on the microphone is the recording's, not a swipe; a locked one is not left by a swipe either
                    physics: owner != null
                        ? const NeverScrollableScrollPhysics()
                        : const PageScrollPhysics(),
                    onPageChanged: (i) => setState(() {
                      _current = Pane.values[i];
                      _away = false;
                    }),
                    children: [
                      _Kept(key: _filesKey, child: widget.files(cover)),
                      _Kept(key: _chatKey, child: widget.chat(false, band)),
                      _Kept(
                        key: _commentsKey,
                        // the same shape as the wide row's, so the pane's state survives a rotation
                        child: Padding(
                          padding: EdgeInsets.zero,
                          child: widget.comments(cover),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
            Positioned(
              top: 0,
              left: 0,
              right: 0,
              height: cover,
              child: IgnorePointer(
                ignoring: hidden,
                child: AnimatedSlide(
                  offset: Offset(0, hidden ? -1 : 0),
                  duration: motion(context, const Duration(milliseconds: 200)),
                  curve: Curves.easeOutCubic,
                  child: Stack(
                    children: [
                      // the status bar, header and tabs sit on a blur that is clear at the pill's lower edge
                      const Positioned.fill(
                        child: BlurBand(key: ValueKey('blur-top'), top: true),
                      ),
                      // the status bar, the header and the tabs take taps; only the fade below the pill passes them to the feed
                      const Positioned(
                        top: 0,
                        left: 0,
                        right: 0,
                        bottom: 4,
                        child: Listener(
                          key: ValueKey('band-solid-top'),
                          behavior: HitTestBehavior.opaque,
                        ),
                      ),
                      Positioned(
                        top: 0,
                        left: 0,
                        right: 0,
                        child: SafeArea(
                          bottom: false,
                          child: short
                              ? Row(
                                  children: [
                                    Expanded(child: widget.header),
                                    Expanded(
                                      child: Padding(
                                        padding: const EdgeInsets.fromLTRB(
                                          0,
                                          8,
                                          8,
                                          8,
                                        ),
                                        child: SizedBox(
                                          height: 40,
                                          child: strip,
                                        ),
                                      ),
                                    ),
                                  ],
                                )
                              : widget.header,
                        ),
                      ),
                      if (!short)
                        Positioned(
                          top: top + headerBox,
                          left: 0,
                          right: 0,
                          height: stripHeight,
                          // a floating pill like the header's, the panes showing beside it
                          child: Padding(
                            padding: const EdgeInsets.fromLTRB(8, 0, 8, 4),
                            child: strip,
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            ),
            // the header slid away while the agent works: its state line stays, thin, so the turn is not missed
            if (short && _away && !_keyboard)
              Positioned(
                top: 0,
                left: 0,
                right: 0,
                child: ListenableBuilder(
                  listenable: widget.tab,
                  builder: (context, _) => sessionActive(widget.tab)
                      ? Stack(
                          children: [
                            const Positioned.fill(child: BlurBand(top: true)),
                            SafeArea(
                              bottom: false,
                              child: Padding(
                                padding: const EdgeInsets.fromLTRB(
                                  16,
                                  4,
                                  16,
                                  8,
                                ),
                                child: Center(
                                  child: StateLine(tab: widget.tab),
                                ),
                              ),
                            ),
                          ],
                        )
                      : const SizedBox.shrink(),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

/// The tabs: three labels in a pill, the current one sliding with the page, a count badge on Comments.
class PaneStrip extends StatelessWidget {
  const PaneStrip({
    super.key,
    required this.page,
    required this.pending,
    required this.onTap,
    this.tab,
  });
  final PageController page;
  final Comments pending;

  /// The window whose mode is written under Chat; null writes none.
  final WindowTab? tab;
  final void Function(Pane) onTap;

  @override
  Widget build(BuildContext context) {
    final lang = Localizations.localeOf(context).languageCode;
    return ListenableBuilder(
      listenable: Listenable.merge([page, pending, ?tab]),
      builder: (context, _) {
        final mode = tab == null ? null : shownMode(tab!);
        return FolderTabs(
          labels: [
            webString(WebKey.files, lang),
            webString(WebKey.chat, lang),
            webString(WebKey.comments, lang),
          ],
          at: page.hasClients && page.position.haveDimensions
              ? (page.page ?? 1.0)
              : 1.0,
          badges: {2: pending.toSend},
          subs: {
            if (mode != null)
              1: (
                text: modeLabel(mode, lang),
                danger: modeWithoutPrompts(mode),
              ),
          },
          onTap: (i) => onTap(Pane.values[i]),
          pill: true,
        );
      },
    );
  }
}
