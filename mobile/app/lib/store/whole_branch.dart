// What the phone's Changes compare a working folder with: only what is not committed (the default), or the whole
// branch from its base. Kept in the vault, one choice for every project.
import 'vault.dart';

class WholeBranch {
  WholeBranch._(this._vault, this._on);

  static const _key = 'wholeBranch';

  static Future<WholeBranch> load(Vault v) async =>
      WholeBranch._(v, await v.read(_key) != null);

  final Vault _vault;
  bool _on;

  bool get on => _on;

  Future<void> choose(bool on) async {
    if (on == _on) return;
    _on = on;
    on ? await _vault.write(_key, '1') : await _vault.delete(_key);
  }
}
