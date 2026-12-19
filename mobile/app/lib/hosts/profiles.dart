// Agent profiles on the phone (issue 776): which of them the app sees and how rows group by them. The phone only shows
// them (no moving, no settings). Profile ids are per computer (only `main` is the same everywhere), so a profile is its
// name, compared without case; an older host sends none.
import 'package:flutter/painting.dart';
import 'package:nb_protocol/nb_protocol.dart' show ProfileTag;

import 'host_link.dart';

String _key(ProfileTag p) => p.name.toLowerCase();

/// How many profiles by name the [links] list, windows and recent folders: below two nothing of them shows.
int profileCount(Iterable<HostLink> links) => {
  for (final l in links.where((l) => l.state != LinkState.unpaired)) ...[
    for (final w in l.windows) ?w.profile?.name.toLowerCase(),
    for (final r in l.recent) ?r.profile?.name.toLowerCase(),
  ],
}.length;

/// [rows] grouped by profile: the main profile first, then by name, rows with none (an older host's) last under a null
/// profile; inside a group the order given. The group's tag is its first row's.
List<({ProfileTag? profile, List<T> rows})> groupByProfile<T>(
  Iterable<T> rows,
  ProfileTag? Function(T) profileOf,
) {
  final by = <String, ({ProfileTag tag, List<T> rows})>{};
  final untagged = <T>[];
  for (final r in rows) {
    final p = profileOf(r);
    if (p == null) {
      untagged.add(r);
    } else {
      by.putIfAbsent(_key(p), () => (tag: p, rows: <T>[])).rows.add(r);
    }
  }
  final groups = by.values.toList()
    ..sort((a, b) {
      final main = (b.tag.id == 'main' ? 1 : 0) - (a.tag.id == 'main' ? 1 : 0);
      return main != 0
          ? main
          : a.tag.name.toLowerCase().compareTo(b.tag.name.toLowerCase());
    });
  return [
    for (final g in groups) (profile: g.tag, rows: g.rows),
    if (untagged.isNotEmpty) (profile: null, rows: untagged),
  ];
}

/// A colour the server's palette sends (`#rgb`, `#rrggbb`, `#rrggbbaa`); [fallback] for anything else.
Color profileColour(String hex, Color fallback) {
  final m = RegExp(
    r'^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$',
    caseSensitive: false,
  ).firstMatch(hex);
  if (m == null) return fallback;
  var h = m[1]!;
  if (h.length == 3) h = h.split('').map((c) => '$c$c').join();
  final v = int.parse(h, radix: 16);
  return h.length == 8
      ? Color.fromARGB(
          v & 0xff,
          (v >> 24) & 0xff,
          (v >> 16) & 0xff,
          (v >> 8) & 0xff,
        )
      : Color(0xff000000 | v);
}
