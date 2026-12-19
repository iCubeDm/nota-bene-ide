// The picture of a project folder (protocol 15): stored on the host beside Nota Bene's state, shared by every window of the
// folder, set and removed from this phone. The window list names its version (a hash); the bytes are fetched once per
// version and kept in memory.
import 'dart:async';
import 'dart:convert';
import 'dart:isolate';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:image/image.dart' as img;
import 'package:nb_channel/nb_channel.dart' show AgentAddress, WindowHttp;
import 'package:nb_protocol/nb_protocol.dart'
    show AgentProvider, ProfileTag, ProjectIconAnswer;

import '../media/attach.dart' show Prepared, UnsupportedImage;
import '../store/project_icons.dart';
import '../theme.dart';
import 'host_link.dart';
import 'profiles.dart';

/// The edge of the stored picture; the host takes up to [iconMaxBytes].
const iconEdge = 256;
const iconMaxBytes = 256 * 1024;

class IconError implements Exception {
  IconError(this.what);
  final String what;
  @override
  String toString() => 'IconError: $what';
}

/// [bytes] as the stored icon: a centre square crop of the image, [iconEdge] pixels a side, a PNG (a JPEG when the PNG
/// would pass [iconMaxBytes]). Decoded in an isolate. Throws [UnsupportedImage] for bytes that do not decode.
Future<Prepared> squareIcon(Uint8List bytes) async {
  final r = await Isolate.run(() {
    try {
      return _square(bytes);
    } catch (_) {
      return null; // a truncated file: the decoders also fail with a RangeError or a StateError
    }
  });
  if (r == null) throw UnsupportedImage('image/*');
  return Prepared(r.$1, r.$2);
}

(Uint8List, String)? _square(Uint8List bytes) {
  var im = img.decodeImage(bytes);
  if (im == null) return null;
  im = img.bakeOrientation(im);
  final side = math.min(im.width, im.height);
  im = img.copyCrop(
    im,
    x: (im.width - side) ~/ 2,
    y: (im.height - side) ~/ 2,
    width: side,
    height: side,
  );
  if (side != iconEdge) {
    im = img.copyResize(
      im,
      width: iconEdge,
      height: iconEdge,
      interpolation: img.Interpolation.average,
    );
  }
  final png = img.encodePng(im);
  if (png.length <= iconMaxBytes) return (png, 'image/png');
  return (img.encodeJpg(im, quality: 85), 'image/jpeg');
}

/// PUT /project-icon; the version the host answered.
Future<String> putProjectIcon(WindowHttp http, Prepared p) async {
  final res = await http(
    'PUT',
    '/project-icon',
    headers: {'content-type': p.mime},
    body: p.bytes,
  );
  if (res.status != 200) throw IconError('/project-icon ${res.status}');
  try {
    final j = jsonDecode(utf8.decode(res.body));
    return ProjectIconAnswer.fromJson(j as Map<String, Object?>).icon;
  } on Object {
    // not JSON, or not the answer's shape: falls through
  }
  throw IconError('bad reply');
}

Future<void> deleteProjectIcon(WindowHttp http) async {
  final res = await http('DELETE', '/project-icon');
  if (res.status != 204 && res.status != 200) {
    throw IconError('/project-icon ${res.status}');
  }
}

/// A round avatar: the folder's picture when the window lists one and it has arrived, else [fallback] (the letter).
class ProjectIconAvatar extends StatefulWidget {
  const ProjectIconAvatar({
    super.key,
    required this.link,
    required this.address,
    required this.icon,
    required this.size,
    required this.fallback,
    this.badge,
    this.semanticLabel,
    required this.icons,
    this.path = '/project-icon',
    this.rounded = false,
  });

  final HostLink link;

  /// Where the window's picture is asked for; none: only a picture already fetched is shown.
  final AgentAddress? address;

  /// The version the window list names; null: no picture.
  final String? icon;
  final double size;
  final Widget fallback;

  /// Drawn over the picture (not over [fallback], which is the letter itself): the provider's letter.
  final Widget? badge;

  /// What a screen reader says of the avatar, picture or letter: the provider's name.
  final String? semanticLabel;

  /// The pictures fetched so far, the app's.
  final ProjectIcons icons;

  /// What the picture is fetched from: the folder's, or a profile's (`/profile-icon`, issue 776).
  final String path;

  /// A square with rounded corners instead of a circle.
  final bool rounded;

  @override
  State<ProjectIconAvatar> createState() => _ProjectIconAvatarState();
}

class _ProjectIconAvatarState extends State<ProjectIconAvatar> {
  Uint8List? _bytes;
  bool _loading = false;

  @override
  void initState() {
    super.initState();
    widget.link.addListener(_linkChanged);
    _load();
  }

  @override
  void didUpdateWidget(ProjectIconAvatar old) {
    super.didUpdateWidget(old);
    if (old.link != widget.link) {
      old.link.removeListener(_linkChanged);
      widget.link.addListener(_linkChanged);
    }
    if (old.icon != widget.icon) {
      _bytes = null;
      _load();
    }
  }

  @override
  void dispose() {
    widget.link.removeListener(_linkChanged);
    super.dispose();
  }

  // an avatar that could not fetch (the host was offline) tries again when the link is up
  void _linkChanged() {
    if (_bytes == null && !_loading) _load();
  }

  WindowHttp? get _http {
    final ch = widget.link.channel;
    final a = widget.address;
    if (ch == null || a == null) return null;
    return (method, path, {headers, body}) =>
        ch.http(a.port, method, a.at(path), headers: headers, body: body);
  }

  void _load() {
    final v = widget.icon;
    if (v == null) return;
    final have = widget.icons.cached(v);
    if (have != null) {
      _bytes = have;
      return;
    }
    _loading = true;
    widget.icons.load(v, _http, path: widget.path).then((b) {
      _loading = false;
      if (!mounted || widget.icon != v) return;
      if (b != null) setState(() => _bytes = b);
    });
  }

  Widget _clip(Widget child) => widget.rounded
      ? ClipRRect(
          borderRadius: BorderRadius.circular(widget.size * 0.22),
          child: child,
        )
      : ClipOval(child: child);

  @override
  Widget build(BuildContext context) {
    final b = widget.icon == null ? null : _bytes;
    final Widget inner;
    if (b == null) {
      inner = widget.fallback;
    } else {
      final px = (widget.size * MediaQuery.devicePixelRatioOf(context)).round();
      final badge = widget.badge;
      inner = SizedBox.square(
        dimension: widget.size,
        child: Stack(
          clipBehavior: Clip.none,
          children: [
            _clip(
              Image.memory(
                b,
                key: ValueKey(
                  widget.path.substring(1),
                ), // project-icon, profile-icon
                width: widget.size,
                height: widget.size,
                fit: BoxFit.cover,
                cacheWidth: px,
                gaplessPlayback: true,
                excludeFromSemantics: true,
                errorBuilder: (_, _, _) => widget.fallback,
              ),
            ),
            if (badge != null) Positioned(left: -2, bottom: -2, child: badge),
          ],
        ),
      );
    }
    final label = widget.semanticLabel;
    return label == null
        ? inner
        : Semantics(label: label, excludeSemantics: true, child: inner);
  }
}

/// A profile's mark (issue 776): its picture, else its first letter on its colour. [address] fetches the picture from a
/// window of that profile; none: only a picture the phone already has.
class ProfileMark extends StatelessWidget {
  const ProfileMark({
    super.key,
    required this.tag,
    required this.size,
    required this.icons,
    this.link,
    this.address,
  });

  final ProfileTag tag;
  final double size;
  final ProjectIcons icons;
  final HostLink? link;
  final AgentAddress? address;

  @override
  Widget build(BuildContext context) {
    final c = Theme.of(context).extension<NbColors>()!;
    final colour = profileColour(tag.colour, c.mutedFg);
    // the muted colour is no fill a white letter reads on in every theme: that mark is its outline and letter
    final fill = colour != c.mutedFg;
    final letter = Container(
      key: const ValueKey('profile-mark'),
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(
        color: fill ? colour : null,
        border: fill ? null : Border.all(color: colour),
        borderRadius: BorderRadius.circular(size * 0.22),
      ),
      child: Text(
        tag.name.isEmpty
            ? ''
            : String.fromCharCode(tag.name.runes.first).toUpperCase(),
        style: TextStyle(
          fontSize: size * 0.6,
          height: 1,
          fontWeight: FontWeight.w700,
          color: fill ? Colors.white : colour,
        ),
      ),
    );
    final l = link;
    return ExcludeSemantics(
      child: l == null
          ? letter
          : ProjectIconAvatar(
              icons: icons,
              link: l,
              address: address,
              icon: tag.icon,
              size: size,
              path: '/profile-icon',
              rounded: true,
              fallback: letter,
            ),
    );
  }
}

/// A row's profile colour as a strip down its left edge (issue 776); no [colour]: the row as it is.
class ProfileStrip extends StatelessWidget {
  const ProfileStrip({super.key, required this.colour, required this.child});

  final String? colour;
  final Widget child;

  @override
  Widget build(BuildContext context) => colour == null
      ? child
      : DecoratedBox(
          key: const ValueKey('profile-strip'),
          decoration: BoxDecoration(
            border: Border(
              left: BorderSide(
                color: profileColour(
                  colour!,
                  Theme.of(context).extension<NbColors>()!.mutedFg,
                ),
                width: 3,
              ),
            ),
          ),
          child: child,
        );
}

/// The provider's name for a screen reader (product names, not translated).
String providerName(AgentProvider? provider) => switch (provider) {
  AgentProvider.claude => 'Claude',
  AgentProvider.codex => 'Codex',
  AgentProvider.omp => 'omp',
  AgentProvider.$unknown || null => '',
};

/// A small round badge with the provider's letter, over a picture.
class ProviderBadge extends StatelessWidget {
  const ProviderBadge({
    super.key,
    required this.letter,
    required this.size,
    required this.fill,
    required this.fg,
    required this.ring,
  });

  final String letter;
  final double size;
  final Color fill, fg, ring;

  @override
  Widget build(BuildContext context) => Container(
    key: const ValueKey('provider-badge'),
    width: size,
    height: size,
    alignment: Alignment.center,
    decoration: BoxDecoration(
      color: fill,
      shape: BoxShape.circle,
      border: Border.all(color: ring, width: 1.5),
    ),
    child: Text(
      letter,
      style: TextStyle(
        fontSize: size * 0.58,
        height: 1,
        fontWeight: FontWeight.w700,
        color: fg,
      ),
    ),
  );
}
