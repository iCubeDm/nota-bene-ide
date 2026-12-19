// Attaching images, as the chat's composer and the comment sheet both do (the web's `useImageIntake`): the attach
// sheet, the pickers and their errors, each image prepared and uploaded to `/attach`; and the strip of thumbnails.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart' show PlatformException, Uint8List;
import 'package:nb_protocol/nb_protocol.dart' show ImageRef;

import '../chat/attach_sheet.dart';
import '../chat/window_tab.dart';
import '../l10n/app_localizations.dart';
import '../comments/strings.g.dart';
import '../theme.dart';
import '../ui/nb_icon.dart';
import 'attach.dart';
import 'gallery.dart';
import 'picker.dart';

/// How an image is prepared before its upload; replaced in tests, where an isolate cannot be waited for.
@visibleForTesting
Future<Prepared> Function(Uint8List, String) prepareFor = prepareImage;

/// A picked image's place on the screen, which the intake fills in: [kept] is false once it was removed (or the screen
/// left); [show] gives the prepared bytes, [done] the upload; [fail] marks it, [drop] takes it away (not an image
/// `/attach` takes).
typedef ImageSlot = ({
  bool Function() kept,
  void Function(Uint8List bytes) show,
  void Function(ImageRef ref) done,
  VoidCallback fail,
  VoidCallback drop,
});

class ImageIntake {
  /// One image is decoded at a time (a photo peaks near 100 MB in the isolate); uploads overlap.
  Future<void> _turn = Future.value();

  /// The attach sheet, then the pickers: each image taken gets a slot from [add] and is prepared and uploaded in the
  /// background. What went wrong is told through [say], for an image only while it is still kept.
  Future<void> attach(
    BuildContext context,
    WindowTab tab, {
    required void Function(String message) say,
    required ImageSlot Function() add,
  }) async {
    final choice = await showAttachSheet(context);
    if (choice == null || !context.mounted) return;
    final t = AppLocalizations.of(context);
    final Picked got;
    try {
      got = switch (choice) {
        AttachFrom(:final source) => await pickImages(source),
        AttachItems(:final items) => await gallerySource.take(items),
      };
    } on PlatformException catch (e) {
      if (!context.mounted) return;
      say(switch (e.code) {
        'denied' => t.attachDenied,
        'busy' => t.attachBusy,
        'unavailable' => t.attachUnavailable,
        _ => t.attachRead,
      });
      return;
    }
    if (!context.mounted) return;
    if (got.skipped.isNotEmpty) say(t.attachTooLarge(got.skipped.join(', ')));
    if (got.unreadable.isNotEmpty) {
      say(t.attachUnreadable(got.unreadable.join(', ')));
    }
    for (final p in got.images) {
      unawaited(_take(tab, p, add(), t, say));
    }
  }

  Future<void> _take(
    WindowTab tab,
    PickedImage p,
    ImageSlot s,
    AppLocalizations t,
    void Function(String) say,
  ) async {
    try {
      final prepared = await _prepare(p, s.kept);
      if (prepared == null || !s.kept()) return;
      s.show(prepared.bytes);
      // the label is the position at the send; this one only has to be something
      final ref = await uploadImage(tab, prepared, '');
      if (s.kept()) s.done(ref);
    } on UnsupportedImage {
      if (!s.kept()) return;
      s.drop();
      say(t.attachUnsupported);
    } on Object {
      if (!s.kept()) return;
      s.fail();
      say(t.attachFailed);
    }
  }

  /// [p] read, prepared and its file deleted, when its turn comes; null when it is no longer [kept] by then. The type
  /// comes from the bytes, the provider's own only when they say nothing.
  Future<Prepared?> _prepare(PickedImage p, bool Function() kept) {
    final run = _turn.then((_) async {
      try {
        if (!kept()) return null;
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
}

/// One thumbnail of a [ThumbStrip].
class Thumbnail {
  const Thumbnail({
    required this.key,
    required this.onRemove,
    this.bytes,
    this.image,
    this.pending = false,
    this.failed = false,
    this.missing = false,
  });

  /// What the tile stands for, so that it keeps its place when one before it goes.
  final Object key;
  final VoidCallback onRemove;
  final Uint8List? bytes;

  /// Shown when there are no [bytes]: another client's picture, read from the window.
  final Widget? image;
  final bool pending;
  final bool failed;

  /// One the host did not give: marked, still there.
  final bool missing;
}

/// The thumbnails of the attached images, each with its remove cross; a failed one has a red frame.
class ThumbStrip extends StatelessWidget {
  const ThumbStrip(this.thumbs, {super.key});
  final List<Thumbnail> thumbs;

  @override
  Widget build(BuildContext context) {
    final t = AppLocalizations.of(context);
    final c = Theme.of(context).extension<NbColors>()!;
    return SizedBox(
      height: 64,
      child: ListView(
        scrollDirection: Axis.horizontal,
        children: [
          for (final i in thumbs)
            Padding(
              key: ObjectKey(i.key),
              // room for the cross, which stands out over the corner
              padding: const EdgeInsets.only(right: 8, top: 4),
              child: Stack(
                clipBehavior: Clip.none,
                children: [
                  Container(
                    key: ValueKey('thumb${i.failed ? '-failed' : ''}'),
                    width: 60,
                    height: 60,
                    decoration: BoxDecoration(
                      borderRadius: BorderRadius.circular(8),
                      border: Border.all(
                        color: i.failed ? c.destructive : c.border,
                        width: i.failed ? 2 : 1,
                      ),
                    ),
                    clipBehavior: Clip.antiAlias,
                    child: i.bytes == null
                        ? i.image
                        : Image.memory(
                            i.bytes!,
                            fit: BoxFit.cover,
                            cacheWidth: 120,
                            errorBuilder: (_, _, _) =>
                                const Center(child: Icon(Icons.image_outlined)),
                          ),
                  ),
                  if (i.pending)
                    const Positioned.fill(
                      child: Center(
                        child: SizedBox.square(
                          dimension: 20,
                          child: CircularProgressIndicator(strokeWidth: 2),
                        ),
                      ),
                    ),
                  if (i.missing)
                    Positioned.fill(
                      child: Center(
                        child: Icon(
                          Icons.broken_image_outlined,
                          color: c.mutedFg,
                          size: 24,
                        ),
                      ),
                    ),
                  if (i.failed)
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
                      onPressed: i.onRemove,
                    ),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}
