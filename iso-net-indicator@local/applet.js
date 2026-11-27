// iso-net-indicator@local/applet.js by jenb 2026
// MIT License
// Setup notes:
// 1. Create a wired or Wi-Fi connection profile called 'Iso-Net'
//    (or change CONNECTION_NAME below to match your profile name).
// 2. In the IPv4 settings for that profile, set the method to "Manual"
//    and give it a static IP address on your isolated network.
// 3. Leave the IPv4 gateway field empty so the profile has no default route.
// When this profile is active with a manual IP and no gateway, this applet
// will show the airplane (isolated) icon instead of the normal internet icon.

const Applet = imports.ui.applet;
const GLib = imports.gi.GLib;
const Gio = imports.gi.Gio;

// ICONS - Cinnamon icons
const ICON_OFFLINE = 'dialog-password-symbolic';
const ICON_ISOLATED = 'airplane-mode-symbolic';
const ICON_CONNECTED = 'network-workgroup-symbolic';

// CHANGE THIS TO THE NAME OF YOUR Iso-Net CONNECTION
const CONNECTION_NAME = 'Iso-Net';

// Only real user ethernet/wifi devices count (ignore bridge, loopback, vpn, docker veth, etc.)
const REAL_DEVICE_TYPES = ['ethernet', 'wifi', '802-3-ethernet', '802-11-wireless'];

// Poll as a backup: Gio.NetworkMonitor often stays "available" while Docker
// bridges/veths are up, so wired disconnect alone may not emit network-changed.
const POLL_SECONDS = 3;

function byteArrayToString(byteArray) {
    if (!byteArray || byteArray.length === 0) return '';
    if (typeof byteArray === 'string') return byteArray;
    return String.fromCharCode.apply(null, byteArray);
}

function isRealUserDevice(type, state) {
    // Externally managed devices (docker veth, libvirt bridges, etc.) report
    // "connected (externally)" — those must not count as online ethernet/wifi.
    if (!state || state.trim().toLowerCase() !== 'connected') {
        return false;
    }
    let t = (type || '').trim().toLowerCase();
    return REAL_DEVICE_TYPES.indexOf(t) >= 0;
}

function checkConnectionState() {
    try {
        // 1. Check connectivity first — "none" = not connected to any network
        // NOTE: GLib.spawn_command_line_sync does not run a shell, so do not
        // append shell redirects like 2>/dev/null (they become literal args).
        let [okConn, stdoutConn, , exitConn] = GLib.spawn_command_line_sync(
            'nmcli -t networking connectivity'
        );
        if (okConn && exitConn === 0) {
            let connectivity = byteArrayToString(stdoutConn).trim().toLowerCase();
            if (connectivity === 'none') {
                return { state: 'offline', reason: 'No network connected' };
            }
        }

        // 2. Real user devices only — STATE must be exactly "connected"
        // (not "connected (externally)" from docker/veth/libvirt).
        let [okDev, stdoutDev, , exitDev] = GLib.spawn_command_line_sync(
            'nmcli -t -f DEVICE,TYPE,STATE,CONNECTION device status'
        );
        if (!okDev || exitDev !== 0) {
            return { state: 'offline', reason: 'Could not get device status' };
        }

        let activeNames = [];
        byteArrayToString(stdoutDev).split('\n').forEach(function (line) {
            if (!line || line.length === 0) return;
            let parts = line.split(':');
            if (parts.length < 4) return;
            let type = parts[1];
            let state = parts[2];
            let connection = parts.slice(3).join(':').trim(); // names may contain ':'
            if (connection.length > 0 && isRealUserDevice(type, state)) {
                activeNames.push(connection);
            }
        });

        if (activeNames.length === 0) {
            return { state: 'offline', reason: 'No network connected' };
        }

        let isoNetActive = activeNames.indexOf(CONNECTION_NAME) >= 0;

        if (!isoNetActive) {
            return { state: 'internet', reason: 'Connected: ' + activeNames.join(', ') };
        }

        // 3. Iso-Net is active — check profile: no gateway, manual
        let [ok, stdout, stderr, exitStatus] = GLib.spawn_command_line_sync(
            'nmcli connection show "' + CONNECTION_NAME + '"'
        );
        if (!ok || exitStatus !== 0) {
            return { state: 'internet', reason: 'Iso-Net profile not found or nmcli failed' };
        }

        let out = byteArrayToString(stdout);
        let gateway = '';
        let method = '';

        out.split('\n').forEach(function (line) {
            let m = line.match(/^\s*ipv4\.gateway\s*:\s*(.*)$/);
            if (m) gateway = (m[1] || '').trim();
            m = line.match(/^\s*ipv4\.method\s*:\s*(.*)$/);
            if (m) method = (m[1] || '').trim();
        });

        let noGateway = !gateway || gateway === '--' || gateway === '';
        let isManual = method === 'manual';

        if (noGateway && isManual) {
            return { state: 'isolated', reason: 'Iso-Net: isolated (no internet, no gateway)' };
        }
        if (!noGateway) {
            return { state: 'internet', reason: 'Iso-Net has gateway: ' + gateway };
        }
        return { state: 'internet', reason: 'Iso-Net method: ' + method + ' (expected manual)' };
    } catch (e) {
        return { state: 'offline', reason: 'Error: ' + e.message };
    }
}

function MyApplet(orientation, panel_height, instance_id) {
    this._init(orientation, panel_height, instance_id);
}

MyApplet.prototype = {
    __proto__: Applet.IconApplet.prototype,

    _init: function (orientation, panel_height, instance_id) {
        Applet.IconApplet.prototype._init.call(this, orientation, panel_height, instance_id);
        this._networkMonitor = Gio.NetworkMonitor.get_default();
        this._networkChangedId = this._networkMonitor.connect(
            'network-changed',
            () => {
                this._update();
            }
        );
        this._timerId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            POLL_SECONDS,
            () => {
                this._update();
                return GLib.SOURCE_CONTINUE;
            }
        );
        this._update();
    },

    _update: function () {
        let result = checkConnectionState();

        if (result.state === 'offline') {
            this.set_applet_icon_name(ICON_OFFLINE);
            this.set_applet_tooltip(_(result.reason));
        } else if (result.state === 'isolated') {
            this.set_applet_icon_name(ICON_ISOLATED);
            this.set_applet_tooltip(_(result.reason));
        } else {
            this.set_applet_icon_name(ICON_CONNECTED);
            this.set_applet_tooltip(_(result.reason));
        }
    },

    on_applet_removed_from_panel: function () {
        if (this._timerId) {
            GLib.source_remove(this._timerId);
            this._timerId = 0;
        }
        if (this._networkMonitor && this._networkChangedId) {
            this._networkMonitor.disconnect(this._networkChangedId);
            this._networkChangedId = 0;
        }
        this._networkMonitor = null;
    }
};

function main(metadata, orientation, panel_height, instance_id) {
    return new MyApplet(orientation, panel_height, instance_id);
}
