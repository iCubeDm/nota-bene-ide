// Which projects of the list the person unfolded or folded, by `hostId root`, kept in the vault. One they never touched
// follows the list's own rule (a project with several chats is unfolded).
import 'dart:async';
import 'dart:convert';

import 'vault.dart';

class Folds {
  Folds._(this._vault, this._open);

  static const _key = 'folds';

  /// Kept choices: the latest ones.
  static const _max = 200;

  static Future<Folds> load(Vault v) async {
    var open = <String, bool>{};
    try {
      open = (jsonDecode(await v.read(_key) ?? '{}') as Map).cast();
    } on Object {
      // unreadable: the list's own rule
    }
    return Folds._(v, {...open});
  }

  final Vault _vault;
  final Map<String, bool> _open;

  bool open(String id, {required bool orElse}) => _open[id] ?? orElse;

  void set(String id, bool open) {
    _open.remove(id);
    _open[id] = open;
    while (_open.length > _max) {
      _open.remove(_open.keys.first);
    }
    unawaited(_vault.write(_key, jsonEncode(_open)));
  }
}
