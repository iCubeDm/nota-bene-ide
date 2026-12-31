// A window's chat as a route: it owns the tab (made on push, closed on pop) and puts the composer, the agent menu,
// the asks and the window cover around the feed.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:nb_channel/nb_channel.dart';

import '../hosts/host_link.dart';
import '../l10n/app_localizations.dart';
import '../notify/visible.dart';
import '../sdk.dart';
import '../theme.dart';
import '../ui/blur_band.dart';
import '../comments/comment_strip.dart';
import '../comments/comments_pane.dart';
import '../files/files_pane.dart';
import 'chat_header.dart';
import 'chat_screen.dart';
import 'panes.dart';
import 'composer.dart';
import 'feed.dart';
import 'one_tab.dart';
import 'context_sheet.dart';
import 'window_sheet.dart';
import 'permission_sheet.dart';
import 'window_tab.dart';

class ChatRoute extends StatefulWidget {
  const ChatRoute({
    super.key,
    required this.link,
    required this.window,
    required this.stores,
    this.visible,
    this.links,
    this.onOpen,
    this.onTab,
    this.retry,
  });

  final HostLink link;

  /// The window as it was listed when the chat opened; the tab follows it by its key.
  final HostWindow window;
  final AppStores stores;

  /// The app's links, for the profile chip.
  final Links? links;

  /// Goes to another window's chat; none (as in tests): sessions open in this chat only.
  final void Function(HostWindow w)? onOpen;

  /// Whether the app is on screen: the window is told the person looks only while it is (none, as in tests: not told).
  final AppVisible? visible;

  /// for tests: the tab once made
  final void Function(WindowTab tab)? onTab;
  final Future<void> Function(Duration)? retry;

  @override
  State<ChatRoute> createState() => _ChatRouteState();
}

class _ChatRouteState extends State<ChatRoute> {
  late final WindowTab _tab = WindowTab(
    widget.link,
    widget.window,
    stores: widget.stores,
    visible: widget.visible,
    links: widget.links,
    retry: widget.retry,
  );
  PermissionWatcher? _asks;
  final _panes = PanesController();
  final _focus_ = ChatFocus();
  final _filesNav = GlobalKey<NavigatorState>();
  final _depth = PaneDepth();
  final _focus = FocusNode();
  final _band = ValueNotifier<double>(0);

  @override
  void initState() {
    super.initState();
    widget.onTab?.call(_tab);
    widget.link.addListener(_follow);
    _tab.addListener(_follow);
    widget.visible?.open(widget.link.host.id, _shown);
    _follow();
  }

  /// The key the chat was last shown under (the window's key can change: a duplicate's id).
  late String _shown = _tab.connection.key;

  /// The chat in front keeps its window's current key.
  void _follow() {
    if (_tab.connection.key == _shown) return;
    widget.visible?.close(widget.link.host.id, _shown);
    _shown = _tab.connection.key;
    widget.visible?.open(widget.link.host.id, _shown);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _asks ??= PermissionWatcher(_tab, context);
  }

  @override
  void dispose() {
    widget.link.removeListener(_follow);
    _tab.removeListener(_follow);
    // the window marked what was shown here read (it was told the person looked): the list shows it so before its next
    // poll says, once the tree settles (the list listens)
    final w = _tab.connection.window;
    if (w != null && _tab.toldLooking) {
      final unread = widget.stores.unread, host = widget.link.host.id;
      scheduleMicrotask(() => unread.read(host, w));
    }
    widget.visible?.close(widget.link.host.id, _shown);
    _asks?.dispose();
    _tab.dispose();
    _depth.dispose();
    _focus.dispose();
    _band.dispose();
    super.dispose();
  }

  /// Reply: the quote goes after what is already typed, and the field is focused with the caret behind it.
  void _reply(String quote) {
    final draft = _tab.draft.text;
    final had = draft.text;
    final sep = had.isEmpty || had.endsWith('\n') ? '' : '\n';
    final text = '$had$sep$quote';
    draft.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
    _focus.requestFocus();
  }

  Widget? _item(BuildContext context, FeedItem it) {
    if (it is! PermissionItem) return null;
    if (it.prompt != null) return PromptCard(item: it, tab: _tab);
    if (it.answer != null || it.archived) return null;
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    return Align(
      alignment: Alignment.centerLeft,
      child: TextButton.icon(
        onPressed: () => _asks?.open(it),
        icon: Icon(Icons.help_outline, color: c.accent, size: 18),
        label: Text(
          moveAsk(t, it)?.title ?? t.permissionAsked(it.toolName),
          style: TextStyle(color: c.accent),
        ),
      ),
    );
  }

  /// A comment on a message was tapped in the comments pane: the chat comes back and scrolls to it.
  Future<void> _toMessage(String id) async {
    _panes.show(Pane.chat);
    await Future<void>.delayed(const Duration(milliseconds: 300));
    if (mounted) await _focus_.scrollTo(id);
  }

  // listens to nothing: each part listens to what it shows, so a streamed reply rebuilds the feed alone
  @override
  Widget build(BuildContext context) => _SnackRoom(
    band: _band,
    child: ChatPanes(
      tab: _tab,
      controller: _panes,
      filesNavigator: _filesNav,
      depth: _depth,
      header: ChatHeader(
        tab: _tab,
        onTapTitle: () => showWindowSheet(context, _tab, onOpen: widget.onOpen),
        onTapRing: () => showContextSheet(context, _tab),
      ),
      chat: (wide, top) => ChatScreen(
        tab: _tab,
        showHeader: wide,
        extraTop: top,
        focus: _focus_,
        onBand: (h) => _band.value = h,
        onTapTitle: () => showWindowSheet(context, _tab, onOpen: widget.onOpen),
        onTapRing: () => showContextSheet(context, _tab),
        bottom: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            CommentStrip(tab: _tab, onTap: () => _panes.show(Pane.comments)),
            Composer(tab: _tab, focus: _focus),
          ],
        ),
        overlay: OneTabOverlay(tab: _tab),
        itemBuilder: _item,
        onReply: _reply,
      ),
      files: (top) => FilesPane(
        tab: _tab,
        navigatorKey: _filesNav,
        observers: [_depth],
        topInset: top,
      ),
      comments: (top) =>
          CommentsPane(tab: _tab, topInset: top, onChat: _toMessage),
    ),
  );
}

/// The chat's scaffold: its snackbars float above [band] (the field) and the row of round buttons over it, whichever
/// part of the chat shows them.
class _SnackRoom extends StatelessWidget {
  const _SnackRoom({required this.band, required this.child});
  final ValueNotifier<double> band;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return ValueListenableBuilder<double>(
      valueListenable: band,
      // the chat keeps the theme it had: a field that grows a line does not rebuild it
      child: Theme(data: theme, child: child),
      builder: (context, band, child) => Theme(
        data: theme.copyWith(
          snackBarTheme: theme.snackBarTheme.copyWith(
            behavior: SnackBarBehavior.floating,
            insetPadding: EdgeInsets.fromLTRB(8, 0, 8, band + floatingRow + 8),
          ),
        ),
        child: Scaffold(body: child),
      ),
    );
  }
}
