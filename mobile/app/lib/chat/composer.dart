// The message field: the text, with the paperclip and the mic (Send once there is something to send) inside it, and a
// floating Stop while the agent works. Sending while the agent works asks first and then interrupts (force), as the
// desktop does; a send the window refuses gives its text back. The draft is the window's ([DraftSync], issue 174),
// written whenever; the send waits for an open window.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show PlatformException, Uint8List;
import 'package:nb_protocol/nb_protocol.dart';

import '../l10n/app_localizations.dart';
import '../comments/strings.g.dart';
import '../dictation/whisper_sheet.dart';
import '../media/attach.dart';
import '../media/gallery.dart';
import '../media/picker.dart';
import '../theme.dart';
import '../ui/blur_band.dart';
import '../ui/nb_icon.dart';
import '../store/voice_lang.dart';
import '../voice/record_session.dart';
import '../voice/recorder.dart';
import 'attach_sheet.dart';
import 'draft_sync.dart';
import 'media_card.dart' show WindowPicture;
import 'message_field.dart';
import 'nest_buttons.dart';
import 'panes.dart' show shortScreen;
import 'send_now.dart';
import 'window_tab.dart';

/// How an image is prepared before its upload; replaced in tests, where an isolate cannot be waited for.
@visibleForTesting
Future<Prepared> Function(Uint8List, String) prepareFor = prepareImage;

class Composer extends StatefulWidget {
  const Composer({super.key, required this.tab, this.focus});
  final WindowTab tab;
  final FocusNode? focus;

  @override
  State<Composer> createState() => _ComposerState();
}

class _ComposerState extends State<Composer> {
  DraftSync get _draft => widget.tab.draft;
  TextEditingController get _text => _draft.text;
  List<DraftPicture> get _drafts => _draft.pictures;
  StreamSubscription<ServerEventSendRefused>? _refused;
  StreamSubscription<void>? _elsewhere;
  ({String id, String text, Set<String> comments, List<DraftPicture> images})?
  _last;
  late final _session = RecordSession(
    onRecorded: _recorded,
    onError: _recordFailed,
  );

  /// The field's focus: the page's, else its own (⇤ and ⇥ show only while it is focused).
  FocusNode? _own;
  late final _focus = widget.focus ?? (_own = FocusNode());

  @override
  void initState() {
    super.initState();
    _refused = widget.tab.windowState.refusals.listen(_onRefused);
    _elsewhere = widget.tab.comments.changedElsewhere.listen((_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            webString(
              WebKey.commentChangedElsewhere,
              Localizations.localeOf(context).languageCode,
            ),
          ),
        ),
      );
    });
    _text.addListener(_changed);
    _focus.addListener(_changed);
  }

  void _changed() => setState(() {});

  @override
  void dispose() {
    _text.removeListener(_changed);
    _focus.removeListener(_changed);
    _own?.dispose();
    _refused?.cancel();
    _elsewhere?.cancel();
    _session.dispose();
    super.dispose();
  }

  void _onRefused(ServerEventSendRefused r) {
    final last = _last;
    if (!mounted || last == null || last.id != r.id) return;
    widget.tab.comments.unsending(last.comments);
    if (_text.text.isEmpty) _text.text = last.text;
    // as the desktop: the images come back only into an empty draft, they are not mixed with newer ones
    if (_drafts.isEmpty) _draft.addAll(last.images);
    final t = AppLocalizations.of(context);
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          r.reason == ServerEventSendRefusedReason.switching
              ? t.refusedSwitching
              : t.refusedBusy,
        ),
      ),
    );
  }

  /// Picks from [source], then prepares and uploads each image in the background.
  Future<void> _attach() async {
    final choice = await showAttachSheet(context);
    if (choice == null || !mounted) return;
    final t = AppLocalizations.of(context);
    final Picked got;
    try {
      got = switch (choice) {
        AttachFrom(:final source) => await pickImages(source),
        AttachItems(:final items) => await gallerySource.take(items),
      };
    } on PlatformException catch (e) {
      if (!mounted) return;
      _say(switch (e.code) {
        'denied' => t.attachDenied,
        'busy' => t.attachBusy,
        'unavailable' => t.attachUnavailable,
        _ => t.attachRead,
      });
      return;
    }
    if (!mounted) return;
    if (got.skipped.isNotEmpty) _say(t.attachTooLarge(got.skipped.join(', ')));
    if (got.unreadable.isNotEmpty) {
      _say(t.attachUnreadable(got.unreadable.join(', ')));
    }
    for (final p in got.images) {
      final d = DraftPicture();
      _draft.add(d);
      unawaited(_upload(d, p));
    }
  }

  void _say(String message) => ScaffoldMessenger.of(
    context,
  ).showSnackBar(SnackBar(content: Text(message)));

  /// The images wait here for their turn: preparing one decodes it in an isolate (a photo peaks near 100 MB), so one
  /// at a time. Uploads overlap.
  Future<void> _turn = Future.value();

  /// [p] read, prepared and its file deleted, when its turn comes; null when it was removed or the composer left
  /// meanwhile. The type comes from the bytes, the provider's own only when they say nothing.
  Future<Prepared?> _prepare(DraftPicture d, PickedImage p) {
    final run = _turn.then((_) async {
      try {
        if (!mounted || !_drafts.contains(d)) return null;
        final bytes = await p.read();
        final seen = imageMime(bytes, p.name);
        return await prepareFor(bytes, seen == 'image/*' ? p.mime : seen);
      } finally {
        await p.delete();
      }
    });
    _turn = run.then<void>((_) {}, onError: (Object _) {});
    return run;
  }

  Future<void> _upload(DraftPicture d, PickedImage p) async {
    final t = AppLocalizations.of(context);
    final draft = _draft;
    try {
      final prepared = await _prepare(d, p);
      if (prepared == null) return;
      d.bytes = prepared.bytes;
      if (mounted) setState(() {});
      // the label is the position at the send (`composeSend`); this one only has to be something
      final ref = await uploadImage(widget.tab, prepared, '');
      // the chat left (its draft went with it), or the image was removed meanwhile
      if (!mounted || !draft.pictures.contains(d)) return;
      d.ref = ref;
    } on UnsupportedImage {
      if (!mounted) return;
      draft.remove(d);
      _say(t.attachUnsupported);
      return;
    } on Object {
      if (!mounted) return;
      d.failed = true;
      _say(t.attachFailed);
    }
    draft.uploaded(d);
  }

  bool get _uploading => _drafts.any((d) => d.pending);
  bool get _failed => _drafts.any((d) => d.failed);

  /// A recording was released (or sent from the lock or the preview): it goes to the window as a voice message of its
  /// own, never with the typed text or the images; the pending comments ride along (the mic shows while the field is
  /// empty, comments or not). While the agent works it asks, as a typed send does; dismissed, the recording waits in the
  /// preview.
  Future<void> _recorded(Uint8List wav, Duration length) async {
    if (!mounted) return;
    // read now: the chat may be left while the question is up, and the recording still goes out (the outbox outlives it)
    final lang = voiceLangOf(context);
    final detect = voiceDetectOf(context);
    final textLang = Localizations.localeOf(context).languageCode;
    final sent = await widget.tab.sendVoice(
      wav,
      lang,
      detect: detect,
      commentLang: textLang,
      ask: () => askSendNow(context),
    );
    // dismissed: the recording waits in the preview, if there is still one to wait in
    if (!sent && mounted) _session.restore(wav);
  }

  void _recordFailed(RecordFailure why) {
    if (!mounted) return;
    final t = AppLocalizations.of(context);
    _say(why == RecordFailure.denied ? t.dictationDenied : t.voiceRecordFailed);
  }

  /// Back (or any pop) with a recording: it stops into the preview and the user chooses; nothing is dropped unasked.
  Future<void> _leave() async {
    if (_session.phase == RecordPhase.recording && _session.holding) return;
    await _session.stopToPreview();
    if (!mounted || _session.phase != RecordPhase.preview) return;
    final t = AppLocalizations.of(context);
    final nav = Navigator.of(context);
    final choice = await showDialog<String>(
      context: context,
      builder: (c) => AlertDialog(
        title: Text(t.voiceLeaveTitle),
        content: Text(t.voiceLeaveBody),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(c),
            child: Text(webString(WebKey.cancel, t.localeName)),
          ),
          TextButton(
            onPressed: () => Navigator.pop(c, 'delete'),
            child: Text(webString(WebKey.del, t.localeName)),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(c, 'send'),
            child: Text(webString(WebKey.send, t.localeName)),
          ),
        ],
      ),
    );
    if (choice == null || !mounted) return;
    if (choice == 'send') {
      await _session.send();
      // the busy question was dismissed: the recording is back in the preview, and the chat stays
      if (_session.phase == RecordPhase.preview) return;
    } else {
      _session.cancel();
    }
    // the outbox has the message now (it outlives this chat)
    unawaited(nav.maybePop());
  }

  Future<void> _send() async {
    final text = _text.text.trim();
    if (_uploading || _failed) return;
    // a `! cmd` as the desktop reads it (shellMode.ts): the phone runs none, and it must not reach the agent as a prompt
    final raw = _text.text;
    if (raw.startsWith('!') &&
        !raw.startsWith('![') &&
        !raw.trimRight().contains('\n')) {
      _say(AppLocalizations.of(context).shellOnComputer);
      return;
    }
    if (text.isEmpty &&
        widget.tab.comments.sendable.isEmpty &&
        _drafts.isEmpty) {
      return;
    }
    // the pending comments leave with it, in the desktop's batch; the server marks them sent
    final lang = Localizations.localeOf(context).languageCode;
    var drafts = const <DraftPicture>[];
    final sent = await widget.tab.send(
      text,
      lang: lang,
      ask: () async {
        final now = await askSendNow(context);
        // an image that started uploading while the question was up holds the message back
        return mounted && !_uploading && !_failed ? now : null;
      },
      images: () => [for (final d in drafts = List.of(_drafts)) d.ref!],
    );
    // the text stays when the window is not there to take it (the tab went offline or was taken meanwhile)
    if (sent == null) return;
    _last = (id: sent.id, text: text, comments: sent.comments, images: drafts);
    // only what was sent leaves: an image added while the dialog was up stays for the next message
    _draft.sent(drafts);
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([
      widget.tab,
      widget.tab.comments,
      widget.tab.draft,
      _session,
    ]),
    builder: (context, _) {
      final t = AppLocalizations.of(context);
      final open = widget.tab.connection.state == TabState.open;
      final c = Theme.of(context).extension<NbColors>()!;
      final uploading = _uploading;
      final hasContent = _text.text.trim().isNotEmpty || _drafts.isNotEmpty;
      // issue 655: pending comments are sent by Send alone too, or ride along with a recording
      final pending = widget.tab.comments.sendable.isNotEmpty;
      final canSend = open && !uploading && !_failed && (hasContent || pending);
      final recording = _session.active;
      // the mic while the field is empty (and no image waits), Send otherwise, both while comments wait
      final mic = !hasContent || recording;
      final send = hasContent || (pending && !recording);
      final nest = !recording && NestButtons.shown(_draft.text, _focus);
      final band = FloatingRoom.bandOf(context);
      return PopScope(
        // a recording is never dropped by a back press: it is asked about
        canPop: !recording,
        onPopInvokedWithResult: (didPop, _) {
          if (!didPop) _leave();
        },
        child: Padding(
          key: const ValueKey('composer'),
          padding: const EdgeInsets.fromLTRB(8, 4, 8, 8),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (_drafts.isNotEmpty) _strip(t, c),
              _field(
                t,
                open: open,
                recording: recording,
                mic: mic,
                send: send,
                canSend: canSend,
                uploading: uploading,
                nest: nest,
              ),
              if (nest && band != null)
                _FloatingNest(
                  link: band,
                  child: NestButtons(text: _draft.text, focus: _focus),
                ),
            ],
          ),
        ),
      );
    },
  );

  /// The rounded field with everything inside it (see [MessageField]). Grey Stop (while the agent works) and paperclip
  /// (while text is typed) float 12 above the right button.
  Widget _field(
    AppLocalizations t, {
    required bool open,
    required bool recording,
    required bool mic,
    required bool send,
    required bool canSend,
    required bool uploading,
    required bool nest,
  }) => MessageField(
    controller: _text,
    focus: _focus,
    hint: t.messageHint,
    // a short screen keeps its height for the feed
    maxLines: shortScreen(context) ? 3 : 6,
    session: _session,
    open: open,
    whisperAvailable: transcribes(widget.tab),
    onWhisperMissing: () => showWhisperSheet(context, widget.tab),
    showMic: mic,
    showSend: send,
    canSend: canSend,
    sending: uploading,
    onSend: _send,
    onAttach: _attach,
    // the layout of the row does not change: the portal floats over the feed. The hold hides it (the big circle and
    // the lock are drawn over that place); a locked recording leaves the finger, and the turn can still be stopped.
    // The paperclip floats while text is typed (it left the row to leave the text its width), never while recording.
    floating: (link) {
      final holding = recording && _session.holding;
      final stop = open && widget.tab.windowState.busy && !holding;
      final clip = _text.text.isNotEmpty && !recording && !holding;
      final room = FloatingRoom.maybeOf(context);
      if (room != null && room.value != (clip || nest)) {
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) room.value = clip || nest;
        });
      }
      return stop || clip
          ? _FloatingButtons(
              link: link,
              buttons: [
                if (clip)
                  (
                    key: const ValueKey('attach-floating'),
                    label: t.attach,
                    glyph: NbGlyph.clip,
                    onTap: open ? _attach : null,
                  ),
                if (stop)
                  (
                    key: const ValueKey('stop'),
                    label: t.stop,
                    glyph: NbGlyph.stop,
                    onTap: () => widget.tab.connection.send(
                      const ClientMessageInterrupt(),
                    ),
                  ),
              ],
            )
          : const SizedBox.shrink();
    },
  );

  /// The drafts' thumbnails above the pill: each with its remove cross, a failed one with a red frame.
  Widget _strip(AppLocalizations t, NbColors c) => SizedBox(
    height: 64,
    child: Padding(
      padding: const EdgeInsets.only(bottom: 4),
      child: ListView(
        scrollDirection: Axis.horizontal,
        children: [
          for (final d in _drafts)
            Padding(
              key: ValueKey(d.failed ? 'draft-failed' : 'draft'),
              padding: const EdgeInsets.only(right: 8),
              child: Stack(
                children: [
                  Container(
                    width: 60,
                    height: 60,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(
                        color: d.failed ? c.destructive : c.border,
                        width: d.failed ? 2 : 1,
                      ),
                    ),
                    clipBehavior: Clip.antiAlias,
                    child: switch (d) {
                      DraftPicture(:final bytes?) => Image.memory(
                        bytes,
                        fit: BoxFit.cover,
                        cacheWidth: 120,
                        errorBuilder: (_, _, _) =>
                            const Center(child: Icon(Icons.image_outlined)),
                      ),
                      // another client's: read from the window
                      DraftPicture(:final ref?) => WindowPicture(
                        tab: widget.tab,
                        url: '/attach/${ref.id}',
                        width: 60,
                      ),
                      _ => null,
                    },
                  ),
                  if (d.pending)
                    const Positioned.fill(
                      child: Center(
                        child: SizedBox.square(
                          dimension: 20,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      ),
                    ),
                  if (d.failed)
                    Positioned.fill(
                      child: Center(
                        child: Icon(
                          Icons.error_outline,
                          color: c.destructive,
                          size: 24,
                        ),
                      ),
                    ),
                  Positioned(
                    top: -4,
                    right: -4,
                    child: IconButton(
                      tooltip: webString(WebKey.remove, t.localeName),
                      visualDensity: VisualDensity.compact,
                      padding: EdgeInsets.zero,
                      constraints: const BoxConstraints.tightFor(
                        width: 24,
                        height: 24,
                      ),
                      icon: const NbIcon(NbGlyph.close, size: 12),
                      style: IconButton.styleFrom(
                        backgroundColor: c.popover,
                        foregroundColor: c.foreground,
                      ),
                      onPressed: () => _draft.remove(d),
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    ),
  );
}

/// One floating round button: a key, the label of its tooltip and Semantics, a glyph and its action (null: off).
typedef _Floater = ({
  Key key,
  String label,
  NbGlyph glyph,
  VoidCallback? onTap,
});

/// ⇤ and ⇥ above the band at the bottom of the chat, at the field's left: over the feed, which keeps its last message
/// clear of them, not over the strips of images and comments in the band.
class _FloatingNest extends StatefulWidget {
  const _FloatingNest({required this.link, required this.child});
  final LayerLink link;
  final Widget child;

  @override
  State<_FloatingNest> createState() => _FloatingNestState();
}

class _FloatingNestState extends State<_FloatingNest> {
  final _portal = OverlayPortalController()..show();

  @override
  Widget build(BuildContext context) => OverlayPortal(
    controller: _portal,
    overlayChildBuilder: (_) => CompositedTransformFollower(
      link: widget.link,
      showWhenUnlinked: false,
      targetAnchor: Alignment.topLeft,
      followerAnchor: Alignment.bottomLeft,
      // the composer's side margin, and as far above the band
      offset: const Offset(8, -8),
      child: Align(alignment: Alignment.bottomLeft, child: widget.child),
    ),
  );
}

/// Grey 44 round buttons 12 above the right button of the field (Stop while the agent works, the paperclip once text is
/// typed), on the overlay so they float over the feed and take no room from it. The last one sits over the right button,
/// the others to its left, 8 apart.
class _FloatingButtons extends StatefulWidget {
  const _FloatingButtons({required this.link, required this.buttons});
  final LayerLink link;
  final List<_Floater> buttons;

  @override
  State<_FloatingButtons> createState() => _FloatingButtonsState();
}

class _FloatingButtonsState extends State<_FloatingButtons> {
  static const _size = 44.0;
  final _portal = OverlayPortalController();

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _portal.show();
    });
  }

  @override
  Widget build(BuildContext context) => OverlayPortal(
    controller: _portal,
    overlayChildBuilder: (context) {
      final c = Theme.of(context).extension<NbColors>()!;
      return CompositedTransformFollower(
        link: widget.link,
        showWhenUnlinked: false,
        // the last button is centred over the right button: the row ends half a button past its centre
        targetAnchor: Alignment.topCenter,
        followerAnchor: Alignment.bottomRight,
        offset: const Offset(_size / 2, -12),
        child: Align(
          alignment: Alignment.bottomRight,
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              for (final (i, b) in widget.buttons.indexed) ...[
                if (i > 0) const SizedBox(width: 8),
                // named and tappable for TalkBack (the button's own tooltip is not a label)
                Semantics(
                  label: b.label,
                  button: true,
                  onTap: b.onTap,
                  excludeSemantics: true,
                  child: IconButton(
                    key: b.key,
                    tooltip: b.label,
                    icon: NbIcon(b.glyph),
                    style: IconButton.styleFrom(
                      fixedSize: const Size.square(_size),
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      backgroundColor: c.muted,
                      foregroundColor: c.foreground,
                    ),
                    onPressed: b.onTap,
                  ),
                ),
              ],
            ],
          ),
        ),
      );
    },
  );
}
