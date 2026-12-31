import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

import {
    ActivityPolicy,
    EXTENSION_CONTRACT_VERSION,
    DecisionPolicy,
    EXPECTED_SEQUENCE_TIMEOUT_MS,
} from './activity-policy.mjs';
import {
    loadClearedPauseRecord,
    loadTrustedPersistedPause,
    pausePathBlocksInput,
    persistPauseRecord,
} from './pause-store.mjs';

const WARNING_SOUND_PLAYER = '/usr/bin/canberra-gtk-play';
const DEFAULT_RESUME_SHORTCUT = 'Super+Shift+F12';
const RESUME_MODIFIERS = ['Super', 'Ctrl', 'Alt', 'Shift'];
const RESUME_NAMED_KEYS = {
    backspace: 'BackSpace', delete: 'Delete', end: 'End', escape: 'Escape',
    home: 'Home', insert: 'Insert', down: 'Down', left: 'Left', right: 'Right',
    up: 'Up', pagedown: 'Page_Down', pageup: 'Page_Up', return: 'Return',
    space: 'space', tab: 'Tab',
};

function parseResumeShortcut(value) {
    if (typeof value !== 'string' || value.length > 64)
        return null;
    const parts = value.trim().toLowerCase().split(/\s*\+\s*/);
    const key = parts.pop();
    const modifiers = RESUME_MODIFIERS.filter(modifier => parts.includes(modifier.toLowerCase()));
    if (modifiers.length !== parts.length || !modifiers.some(modifier => modifier !== 'Shift'))
        return null;
    const namedKey = key.replace('_', '');
    let keyName = null;
    if (/^[a-z0-9]$|^f(?:[1-9]|[12][0-9]|3[0-5])$/.test(key))
        keyName = key.toUpperCase();
    else if (Object.hasOwn(RESUME_NAMED_KEYS, namedKey))
        keyName = RESUME_NAMED_KEYS[namedKey];
    if (!keyName)
        return null;
    return {
        label: [...modifiers, keyName].join('+'),
        accelerator: modifiers.map(modifier => `<${modifier}>`).join('') + keyName,
    };
}

function resumeShortcutFile() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), 'codex-desktop',
        'gnome-resume-shortcut.ini']);
}

function readResumeShortcut() {
    try {
        const file = new GLib.KeyFile();
        file.load_from_file(resumeShortcutFile(), GLib.KeyFileFlags.NONE);
        const shortcut = parseResumeShortcut(file.get_string('ComputerUse', 'ResumeShortcut'));
        if (shortcut)
            return shortcut;
    } catch (_) {}
    return parseResumeShortcut(DEFAULT_RESUME_SHORTCUT);
}

function saveResumeShortcut(shortcut) {
    const path = resumeShortcutFile();
    if (GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o700) !== 0)
        return false;
    const file = new GLib.KeyFile();
    file.set_string('ComputerUse', 'ResumeShortcut', shortcut.label);
    try {
        return file.save_to_file(path);
    } catch (_) {
        return false;
    }
}

function playHumanControlWarningSound() {
    if (GLib.file_test(WARNING_SOUND_PLAYER, GLib.FileTest.IS_EXECUTABLE)) {
        try {
            const process = Gio.Subprocess.new(
                [WARNING_SOUND_PLAYER, '-i', 'dialog-warning'],
                Gio.SubprocessFlags.STDOUT_SILENCE |
                    Gio.SubprocessFlags.STDERR_SILENCE);
            process.wait_async(null, (completedProcess, result) => {
                try {
                    completedProcess.wait_finish(result);
                } catch (_) {}
            });
            return;
        } catch (_) {}
    }

    new MessageTray.Sound(null, 'dialog-warning').play();
}

// dbus-surface:begin
// The D-Bus surface and its caller check. This part uses only Gio and GLib:
// tests/gnome_extension_caller.rs runs it outside GNOME Shell.
const SERVICE_NAME = 'com.openai.Codex.WindowControl';
const OBJECT_PATH = '/com/openai/Codex/WindowControl';
const BACKEND = 'gnome-shell-extension';
// Only executables whose file name starts with this may call the whole
// interface: codex-computer-use-linux, codex-computer-use-indicator and
// codex-computer-use-cosmic.
const CALLER_EXECUTABLE_PREFIX = 'codex-computer-use-';
// The Record & Replay and Chronicle plugins link the Computer Use crate into
// their own recorder. These are the exact names they run it under. It only
// observes the desktop, so it gets no method that changes a window or the
// indicator.
const RECORDER_EXECUTABLES = ['SkyLinuxComputerUseClient', 'codex-record-replay-linux'];
const RECORDER_METHODS = ['ListWindows', 'CaptureScreenshot'];
const ACCESS_DENIED = 'org.freedesktop.DBus.Error.AccessDenied';
const WINDOW_CONTROL_XML = `
<node>
  <interface name="${SERVICE_NAME}">
    <method name="ListWindows">
      <arg name="json" type="s" direction="out"/>
    </method>
    <method name="ActivateWindow">
      <arg name="window_id" type="t" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="CaptureScreenshot">
      <arg name="filename" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="MoveWindow">
      <arg name="window_id" type="t" direction="in"/>
      <arg name="x" type="i" direction="in"/>
      <arg name="y" type="i" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="ResizeWindow">
      <arg name="window_id" type="t" direction="in"/>
      <arg name="width" type="i" direction="in"/>
      <arg name="height" type="i" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="ShowIndicator">
      <arg name="event_json" type="s" direction="in"/>
      <arg name="age_ms" type="u" direction="in"/>
    </method>
    <method name="HideIndicator">
      <arg name="shown" type="b" direction="out"/>
    </method>
    <method name="GetIndicatorState">
      <arg name="json" type="s" direction="out"/>
    </method>
    <method name="GetMonitorLayout">
      <arg name="json" type="s" direction="out"/>
    </method>
    <method name="GetActivityState">
      <arg name="json" type="s" direction="out"/>
    </method>
    <method name="BeginInputLease">
      <arg name="lease_id" type="s" direction="in"/>
      <arg name="purpose_code" type="s" direction="in"/>
      <arg name="runtime_session_marker" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="EndInputLease">
      <arg name="lease_id" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="ArmExpectedPointerSequence">
      <arg name="action_id" type="s" direction="in"/>
      <arg name="lease_id" type="s" direction="in"/>
      <arg name="expected_json" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="CancelExpectedPointerSequence">
      <arg name="action_id" type="s" direction="in"/>
      <arg name="lease_id" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="AuthorizeSyntheticScroll">
      <arg name="action_id" type="s" direction="in"/>
      <arg name="lease_id" type="s" direction="in"/>
      <arg name="event_index" type="u" direction="in"/>
      <arg name="source_device" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="authorization_id" type="s" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="ConfirmSyntheticScroll">
      <arg name="authorization_id" type="s" direction="in"/>
      <arg name="action_id" type="s" direction="in"/>
      <arg name="lease_id" type="s" direction="in"/>
      <arg name="event_index" type="u" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="NotifyDiscreteScroll">
      <arg name="direction" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="NotifyAbsoluteMotion">
      <arg name="x" type="d" direction="in"/>
      <arg name="y" type="d" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="NotifyPointerButton">
      <arg name="button" type="u" direction="in"/>
      <arg name="pressed" type="b" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="GetResumeShortcut">
      <arg name="binding" type="s" direction="out"/>
      <arg name="active" type="b" direction="out"/>
      <arg name="error_code" type="s" direction="out"/>
    </method>
    <method name="SetResumeShortcut">
      <arg name="shortcut" type="s" direction="in"/>
      <arg name="binding" type="s" direction="out"/>
      <arg name="active" type="b" direction="out"/>
      <arg name="error_code" type="s" direction="out"/>
    </method>
    <method name="PresentHumanControlNotification">
      <arg name="pause_id" type="s" direction="in"/>
      <arg name="purpose_code" type="s" direction="in"/>
      <arg name="runtime_session_marker" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="RecoverHumanControlNotification">
      <arg name="pause_id" type="s" direction="in"/>
      <arg name="purpose_code" type="s" direction="in"/>
      <arg name="runtime_session_marker" type="s" direction="in"/>
      <arg name="ok" type="b" direction="out"/>
      <arg name="message" type="s" direction="out"/>
    </method>
    <method name="ConsumeHumanControlDecision">
      <arg name="pause_id" type="s" direction="in"/>
      <arg name="session_marker" type="s" direction="in"/>
      <arg name="runtime_session_marker" type="s" direction="in"/>
      <arg name="json" type="s" direction="out"/>
    </method>
  </interface>
</node>
`;

// Defense in depth, not a boundary. Every process of the same user can
// still reach this interface by running or copying an allowed executable,
// or by tracing one. The Unix account is the boundary.
// The check keeps other programs on the session bus from listing, focusing,
// moving, resizing or capturing windows without going through
// codex-computer-use-linux or the recorder.
// GNOME Shell's own Introspect interface limits its callers the same way.
function callerExecutableAllowed(path, method) {
    const name = GLib.path_get_basename(path.replace(/ \(deleted\)$/, ''));
    return name.startsWith(CALLER_EXECUTABLE_PREFIX) ||
        (RECORDER_EXECUTABLES.includes(name) && RECORDER_METHODS.includes(method));
}

function connectionCredentials(connection, sender) {
    return new Promise((resolve, reject) => {
        connection.call_with_unix_fd_list('org.freedesktop.DBus',
            '/org/freedesktop/DBus', 'org.freedesktop.DBus',
            'GetConnectionCredentials', new GLib.Variant('(s)', [sender]),
            new GLib.VariantType('(a{sv})'), Gio.DBusCallFlags.NONE, 5000,
            null, null, (_connection, result) => {
                try {
                    const [reply, fdList] =
                        connection.call_with_unix_fd_list_finish(result);
                    resolve([reply.recursiveUnpack()[0], fdList?.steal_fds() ?? []]);
                } catch (error) {
                    reject(error);
                }
            });
    });
}

// The pid in /proc/self/fdinfo of a pidfd: -1 once the process exited,
// null when the kernel does not report it.
function pidfdPid(fd) {
    const [, contents] = GLib.file_get_contents(`/proc/self/fdinfo/${fd}`);
    const match = new TextDecoder().decode(contents).match(/^Pid:\s*(-?\d+)$/m);
    return match ? Number(match[1]) : null;
}

// Resolves to null when the caller may use the interface, else to the
// reason it may not.
async function callerRefusal(invocation) {
    if (globalThis.global?.context?.unsafe_mode)
        return null;
    const sender = invocation.get_sender();
    let fds = [];
    try {
        let credentials;
        [credentials, fds] = await connectionCredentials(
            invocation.get_connection(), sender);
        if (credentials.UnixUserID !== new Gio.Credentials().get_unix_user())
            return `${SERVICE_NAME} serves only its own user; ${sender} runs as another user`;
        const pid = credentials.ProcessID;
        if (!pid)
            return `${SERVICE_NAME} could not resolve the process of ${sender}`;
        const executable = GLib.file_read_link(`/proc/${pid}/exe`);
        // A pidfd pins the process: the pid was not reused before the
        // executable was read.
        const pidfd = fds[credentials.ProcessFD];
        if (pidfd !== undefined) {
            const pinned = pidfdPid(pidfd);
            if (pinned !== null && pinned !== pid)
                return `${SERVICE_NAME} could not pin the process of ${sender}`;
        }
        const method = invocation.get_method_name();
        if (!callerExecutableAllowed(executable, method)) {
            return `${SERVICE_NAME}.${method} serves only codex-computer-use executables; ` +
                `${sender} runs ${executable}`;
        }
        return null;
    } catch (error) {
        return `${SERVICE_NAME} could not check the caller ${sender}: ${error.message}`;
    } finally {
        for (const fd of fds) {
            try {
                GLib.close(fd);
            } catch (error) {
                // The check has its answer; a failed close must not lose it.
                logError(error, `${SERVICE_NAME} could not close a caller pidfd`);
            }
        }
    }
}

// Handlers for every method of the interface that check the caller first.
// The bus answers credential queries in order, so calls keep their order.
function guardedHandlers(xml, target, refusal = callerRefusal) {
    const handlers = {};
    for (const method of Gio.DBusNodeInfo.new_for_xml(xml).interfaces[0].methods) {
        const name = `${method.name}Async`;
        handlers[name] = (params, invocation) => {
            refusal(invocation).then(reason => {
                if (reason) {
                    invocation.return_dbus_error(ACCESS_DENIED, reason);
                    return;
                }
                try {
                    target[name](params, invocation);
                } catch (error) {
                    logError(error, `${SERVICE_NAME}.${method.name}`);
                    invocation.return_dbus_error(
                        'org.freedesktop.DBus.Error.Failed', error.message);
                }
            }).catch(error => {
                // Without a reply the caller waits for the D-Bus timeout.
                logError(error, `${SERVICE_NAME}.${method.name}`);
                invocation.return_dbus_error(
                    'org.freedesktop.DBus.Error.Failed',
                    `${SERVICE_NAME} could not check the caller: ${error.message}`);
            });
        };
    }
    return handlers;
}
// dbus-surface:end

const WindowControlDBus = GObject.registerClass(
class WindowControlDBus extends GObject.Object {
    constructor() {
        super();

        this._sessionMarker = GLib.uuid_string_random();
        this._decisionPolicy = new DecisionPolicy(
            this._sessionMarker, () => GLib.uuid_string_random());
        this._expectationTimerId = 0;
        this._focusExpectationTimerId = 0;
        this._pointerPollTimerId = 0;
        this._trustedEventTimerId = 0;
        this._trustedEvent = null;
        this._virtualPointer = null;
        this._pressedVirtualButtons = new Map();
        this._sampledPointer = {x: null, y: null};
        this._virtualInputSequence = 0;
        this._lastVirtualInputDelivery = null;
        this._notificationSources = new Map();
        this._notifications = new Map();
        this._activityPolicy = new ActivityPolicy(this._sessionMarker, {
            pauseIdFactory: () => GLib.uuid_string_random(),
            authorizationIdFactory: () => GLib.uuid_string_random(),
            wallClockMs: () => Date.now(),
            pauseFilePresent: () => pausePathBlocksInput(
                GLib.getenv('XDG_RUNTIME_DIR')),
            clearedPauseRecord: () => loadClearedPauseRecord(
                GLib.getenv('XDG_RUNTIME_DIR')),
            persistPause: payload => persistPauseRecord(
                GLib.getenv('XDG_RUNTIME_DIR'), payload),
            presentNotification: (pauseId, purposeCode) =>
                this._presentPauseNotification(pauseId, purposeCode).ok,
            takeResumeAuthorization: (pauseId, sessionMarker) =>
                this._decisionPolicy.takeConsumedResumeAuthorization(
                    pauseId, sessionMarker),
            callerIsAlive: callerId => dbusUniqueNameHasOwner(callerId),
        });
        const hydratedPause = loadTrustedPersistedPause(
            GLib.getenv('XDG_RUNTIME_DIR'));
        if (hydratedPause)
            this._activityPolicy.hydratePersistedPause(hydratedPause);
        this._resumeShortcut = readResumeShortcut();
        this._resumeAccelerator = this._registerResumeAccelerator(this._resumeShortcut);
        this._pollPointerPosition();
        this._activityPolicy.initializeFocus(this._currentFocus());
        this._capturedEventId = global.stage.connect(
            'captured-event', this._onCapturedEvent.bind(this));
        this._focusWindowId = global.display.connect(
            'notify::focus-window', this._onFocusWindowChanged.bind(this));
        this._pointerPollTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, 25, () => {
                this._pollPointerPosition();
                return GLib.SOURCE_CONTINUE;
            });

        this._indicator = new ActivityIndicator();
        this._dbusObject = Gio.DBusExportedObject.wrapJSObject(
            WINDOW_CONTROL_XML, guardedHandlers(WINDOW_CONTROL_XML, this));
        this._dbusObject.export(Gio.DBus.session, OBJECT_PATH);
        this._nameId = Gio.DBus.session.own_name(
            SERVICE_NAME,
            Gio.BusNameOwnerFlags.NONE,
            null,
            () => log(`Codex Window Control lost DBus name ${SERVICE_NAME}`));
    }

    destroy() {
        this._unregisterResumeAccelerator(this._resumeAccelerator);
        this._resumeAccelerator = null;
        this._clearExpectationTimer();
        this._clearFocusExpectationTimer();
        this._clearTrustedEvent();
        if (this._virtualPointer) {
            for (const button of this._pressedVirtualButtons.keys()) {
                try {
                    this._virtualPointer.notify_button(
                        Clutter.CURRENT_TIME,
                        button,
                        Clutter.ButtonState.RELEASED);
                } catch (_) {
                    // Extension teardown cannot retain a virtual button.
                }
            }
        }
        this._pressedVirtualButtons.clear();
        if (this._pointerPollTimerId) {
            GLib.source_remove(this._pointerPollTimerId);
            this._pointerPollTimerId = 0;
        }
        if (this._capturedEventId) {
            global.stage.disconnect(this._capturedEventId);
            this._capturedEventId = 0;
        }
        if (this._focusWindowId) {
            global.display.disconnect(this._focusWindowId);
            this._focusWindowId = 0;
        }
        for (const source of [...this._notificationSources.values()]) {
            source.destroy(
                MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
        }
        this._notificationSources.clear();
        this._notifications.clear();

        this._indicator.destroy();
        if (this._nameId) {
            Gio.DBus.session.unown_name(this._nameId);
            this._nameId = 0;
        }

        this._dbusObject?.unexport();
        this._dbusObject?.run_dispose();
        this._dbusObject = null;
    }

    ShowIndicatorAsync([json, ageMs], invocation) {
        try {
            if (json.length > 4096)
                throw new Error('Indicator event exceeds the datagram limit');
            this._indicator.show(JSON.parse(json), ageMs, invocation.get_sender());
            invocation.return_value(new GLib.Variant('()', []));
        } catch (error) {
            invocation.return_dbus_error(`${SERVICE_NAME}.InvalidIndicatorEvent`, error.message);
        }
    }

    HideIndicatorAsync(_params, invocation) {
        invocation.return_value(new GLib.Variant('(b)', [this._indicator.hide()]));
    }

    GetIndicatorStateAsync(_params, invocation) {
        this._returnJson(invocation, this._indicator.state());
    }

    ListWindowsAsync(_params, invocation) {
        this._returnJson(invocation, this._listWindows());
    }

    ActivateWindowAsync([windowId], invocation) {
        if (!this._guardWindowMutation(
            invocation, ['window_management', 'screenshot_capture',
                'appshot_capture']))
            return;
        const callerId = invocation.get_sender();
        const requestedId = Number(windowId);
        const window = this._listMetaWindows().find(
            candidate => Number(candidate.get_id()) === requestedId);

        if (!window) {
            invocation.return_value(new GLib.Variant('(bs)', [
                false,
                `No window matched window_id ${requestedId}`,
            ]));
            return;
        }

        const expectedFocus = {
            window_id: Number(window.get_id()),
            pid: Number(window.get_pid?.()) || null,
        };
        if (!this._activityPolicy.armExpectedFocus(
            callerId, expectedFocus, monotonicMilliseconds())) {
            this._returnResult(invocation, false, 'Activation rejected');
            return;
        }
        if (this._activityPolicy.publicState(
            monotonicMilliseconds()).focus_expectation)
            this._scheduleFocusExpectationTimeout();

        try {
            if (Main.overview.visible)
                Main.overview.hide();

            if (window.minimized && typeof window.unminimize === 'function')
                window.unminimize();

            Main.activateWindow(window, global.get_current_time());
            // Reconcile synchronous activation before replying. If the shell
            // is still switching, the exact-focus expectation remains armed.
            this._onFocusWindowChanged();
            invocation.return_value(new GLib.Variant('(bs)', [
                true,
                `Activated window_id ${requestedId}`,
            ]));
        } catch (error) {
            this._activityPolicy.cancelExpectedFocus(callerId);
            this._clearFocusExpectationTimer();
            invocation.return_value(new GLib.Variant('(bs)', [
                false,
                `Activation failed: ${error.message}`,
            ]));
        }
    }

    CaptureScreenshotAsync([filename], invocation) {
        const path = String(filename ?? '').trim();
        if (!this._isAllowedScreenshotPath(path)) {
            invocation.return_value(new GLib.Variant('(bs)', [
                false,
                'Screenshot path must be an absolute Codex temp PNG path',
            ]));
            return;
        }

        let stream = null;
        try {
            const file = Gio.File.new_for_path(path);
            stream = file.create(Gio.FileCreateFlags.PRIVATE, null);
            const screenshot = new Shell.Screenshot();
            screenshot.screenshot(false, stream, (_object, result) => {
                let ok = false;
                let message = path;
                try {
                    const finishResult = screenshot.screenshot_finish(result);
                    ok = Array.isArray(finishResult)
                        ? Boolean(finishResult[0])
                        : Boolean(finishResult);
                    if (!ok)
                        message = 'GNOME Shell screenshot returned false';
                } catch (error) {
                    message = `GNOME Shell screenshot failed: ${error.message}`;
                } finally {
                    try {
                        stream.close(null);
                    } catch (error) {
                        if (ok) {
                            ok = false;
                            message = `Failed to close screenshot stream: ${error.message}`;
                        }
                    }
                }
                invocation.return_value(new GLib.Variant('(bs)', [ok, message]));
            });
        } catch (error) {
            try {
                stream?.close(null);
            } catch (_) {
                // Best effort cleanup after the original failure.
            }
            invocation.return_value(new GLib.Variant('(bs)', [
                false,
                `Failed to start GNOME Shell screenshot: ${error.message}`,
            ]));
        }
    }

    MoveWindowAsync([windowId, x, y], invocation) {
        this._withWindow(windowId, invocation, ['window_management'], window => {
            // move_frame positions the frame rect (what list_windows reports).
            window.move_frame(true, x, y);
            return `Moved window_id ${Number(windowId)} to ${x},${y}`;
        });
    }

    ResizeWindowAsync([windowId, width, height], invocation) {
        this._withWindow(windowId, invocation, ['window_management'], window => {
            if (width <= 0 || height <= 0)
                throw new Error(`invalid size ${width}x${height}`);
            // GNOME 49 removed Meta.Window.get_maximized() (use is_maximized())
            // and dropped the flags argument from unmaximize(). Support both
            // API generations: shell 45-48 (get_maximized + flags) and 49+.
            if (window.is_maximized?.())
                window.unmaximize();
            else if (window.get_maximized?.())
                window.unmaximize(Meta.MaximizeFlags.BOTH);
            const rect = window.get_frame_rect();
            window.move_resize_frame(true, rect.x, rect.y, width, height);
            return `Resized window_id ${Number(windowId)} to ${width}x${height}`;
        });
    }

    GetMonitorLayoutAsync(_params, invocation) {
        const monitors = Main.layoutManager.monitors.map(monitor => ({
            index: monitor.index,
            x: monitor.x,
            y: monitor.y,
            width: monitor.width,
            height: monitor.height,
            primary: monitor.index === Main.layoutManager.primaryIndex,
            scale: monitor.geometry_scale ?? 1,
        }));
        this._returnJson(invocation, monitors);
    }

    GetActivityStateAsync(_params, invocation) {
        this._pollPointerPosition();
        const state = this._activityPolicy.publicState(monotonicMilliseconds());
        state.extension_contract_version = EXTENSION_CONTRACT_VERSION;
        state.sampled_pointer = {...this._sampledPointer};
        state.virtual_input_delivery = this._lastVirtualInputDelivery
            ? {...this._lastVirtualInputDelivery}
            : null;
        this._returnJson(invocation, state);
    }

    BeginInputLeaseAsync(
        [leaseId, purposeCode, runtimeSessionMarker], invocation) {
        if (!this._pollPointerPosition()) {
            this._returnResult(
                invocation, false,
                'Input lease rejected because pointer state is unavailable');
            return;
        }
        this._activityPolicy.sampleFocusBeforeLease(this._currentFocus());
        const result = this._activityPolicy.beginInputLease(
            leaseId, purposeCode, runtimeSessionMarker,
            invocation.get_sender());
        this._returnResult(invocation, result.ok, result.ok
            ? 'Input lease registered'
            : 'Input lease rejected');
    }

    EndInputLeaseAsync([leaseId], invocation) {
        const result = this._activityPolicy.endInputLease(
            leaseId, invocation.get_sender());
        if (result.ok) {
            this._clearExpectationTimer();
            this._clearFocusExpectationTimer();
        }
        this._returnResult(invocation, result.ok, result.ok
            ? 'Input lease ended'
            : 'Input lease rejected');
    }

    ArmExpectedPointerSequenceAsync(
        [actionId, leaseId, expectedJson], invocation) {
        try {
            const expected = JSON.parse(expectedJson);
            this._activityPolicy.arm(
                actionId, leaseId, expected, monotonicMilliseconds(),
                invocation.get_sender());
            this._scheduleExpectationTimeout();
            this._returnResult(
                invocation, true, 'Expected pointer sequence armed');
        } catch (_) {
            this._returnResult(
                invocation, false, 'Expected pointer sequence rejected');
        }
    }

    CancelExpectedPointerSequenceAsync([actionId, leaseId], invocation) {
        const cancelled = this._activityPolicy.cancel(
            actionId, leaseId, invocation.get_sender());
        if (cancelled) {
            this._clearExpectationTimer();
            this._clearTrustedEvent();
        }
        this._returnResult(invocation, cancelled, cancelled
            ? 'Expected pointer sequence cancelled'
            : 'No matching expected pointer sequence');
    }

    AuthorizeSyntheticScrollAsync(
        [actionId, leaseId, eventIndex, sourceDevice], invocation) {
        const result = this._activityPolicy.authorizeSyntheticScroll(
            actionId, leaseId, Number(eventIndex), sourceDevice,
            monotonicMilliseconds(), invocation.get_sender());
        invocation.return_value(new GLib.Variant('(bss)', [
            result.ok,
            result.authorizationId,
            result.ok
                ? 'Synthetic scroll emission authorized'
                : `Synthetic scroll authorization rejected: ${result.status}`,
        ]));
    }

    ConfirmSyntheticScrollAsync(
        [authorizationId, actionId, leaseId, eventIndex], invocation) {
        const result = this._activityPolicy.confirmSyntheticScroll(
            authorizationId, actionId, leaseId, Number(eventIndex),
            monotonicMilliseconds(), invocation.get_sender());
        if (result.ok && this._activityPolicy.publicState(
            monotonicMilliseconds()).expectation?.status !== 'armed')
            this._clearExpectationTimer();
        this._returnResult(invocation, result.ok, result.ok
            ? `Synthetic scroll emission ${result.status}`
            : `Synthetic scroll confirmation rejected: ${result.status}`);
    }

    NotifyDiscreteScrollAsync([direction], invocation) {
        if (!this._guardWindowMutation(invocation, ['pointer_scroll']))
            return;
        if (this._trustedEvent?.class === 'motion')
            this._clearTrustedEvent();
        const normalizedDirection = String(direction ?? '').toLowerCase();
        const delta = scrollContinuousDelta(normalizedDirection);
        if (delta === null || this._trustedEvent) {
            this._returnResult(
                invocation, false, 'Protected scroll request rejected');
            return;
        }
        try {
            this._ensureVirtualPointer();
            const pointer = this._activityPolicy.publicState(
                monotonicMilliseconds()).pointer;
            const trustedEvent = {
                class: 'scroll',
                x: pointer.x,
                y: pointer.y,
                button: null,
                scroll_direction: normalizedDirection,
            };
            if (!this._activityPolicy.observePointer(
                trustedEvent, monotonicMilliseconds(), true))
                throw new Error('trusted scroll expectation was rejected');
            const sequence = this._beginVirtualInputDelivery('scroll');
            this._armTrustedEvent({
                class: 'scroll',
                direction: normalizedDirection,
                sourceDevice: null,
                sequence,
            });
            this._virtualPointer.notify_scroll_continuous(
                Clutter.CURRENT_TIME, delta.x, delta.y,
                Clutter.ScrollSource.FINGER,
                Clutter.ScrollFinishFlags.NONE);
            this._returnResult(
                invocation, true, 'Protected scroll event requested');
        } catch (error) {
            this._clearTrustedEvent();
            this._returnResult(
                invocation, false,
                `Protected scroll request failed: ${error.message}`);
        }
    }

    NotifyAbsoluteMotionAsync([x, y], invocation) {
        if (!this._guardWindowMutation(
            invocation, ['pointer_scroll', 'pointer_click']))
            return;
        const targetX = Number(x);
        const targetY = Number(y);
        if (!Number.isFinite(targetX) || !Number.isFinite(targetY) ||
            this._trustedEvent) {
            this._returnResult(
                invocation, false, 'Protected motion request rejected');
            return;
        }
        try {
            this._ensureVirtualPointer();
            const trustedEvent = {
                class: 'motion',
                x: targetX,
                y: targetY,
                button: null,
            };
            if (!this._activityPolicy.observePointer(
                trustedEvent, monotonicMilliseconds(), true))
                throw new Error('trusted motion expectation was rejected');
            if (this._activityPolicy.publicState(
                monotonicMilliseconds()).expectation?.status === 'armed')
                this._scheduleExpectationTimeout();
            const sequence = this._beginVirtualInputDelivery('motion');
            this._armTrustedEvent({
                class: 'motion',
                x: targetX,
                y: targetY,
                sequence,
            });
            this._virtualPointer.notify_absolute_motion(
                Clutter.CURRENT_TIME, targetX, targetY);
            this._returnResult(
                invocation, true, 'Protected motion event requested');
        } catch (error) {
            this._clearTrustedEvent();
            this._returnResult(
                invocation, false,
                `Protected motion request failed: ${error.message}`);
        }
    }

    NotifyPointerButtonAsync([button, pressed], invocation) {
        const callerId = invocation.get_sender();
        const clutterButton = Number(button);
        const isPressed = Boolean(pressed);
        const eventClass = isPressed ? 'button_press' : 'button_release';
        const trustedMotionReachedTarget =
            this._trustedEvent?.class === 'motion' &&
            this._sampledPointer.x === this._trustedEvent.x &&
            this._sampledPointer.y === this._trustedEvent.y;
        if (trustedMotionReachedTarget)
            this._clearTrustedEvent();
        const existingOwner = this._pressedVirtualButtons.get(clutterButton);
        if (isPressed && existingOwner &&
            !dbusUniqueNameHasOwner(existingOwner)) {
            let staleReleased = false;
            try {
                this._ensureVirtualPointer();
                this._virtualPointer.notify_button(
                    Clutter.CURRENT_TIME, clutterButton,
                    Clutter.ButtonState.RELEASED);
                staleReleased = true;
            } catch (_) {
                // The new press remains rejected below if cleanup did not run.
            }
            if (staleReleased)
                this._pressedVirtualButtons.delete(clutterButton);
        }
        const ownsPressedButton =
            this._pressedVirtualButtons.get(clutterButton) === callerId;
        const normalEligibility = this._activityPolicy.mutationEligibility(
            callerId, ['pointer_click']).allowed;
        const cleanupOnly = !isPressed && ownsPressedButton &&
            (!normalEligibility || this._trustedEvent !== null);
        const pointer = this._activityPolicy.publicState(
            monotonicMilliseconds()).pointer;
        if (!Number.isSafeInteger(clutterButton) || clutterButton < 1 ||
            clutterButton > 3 || !Number.isFinite(pointer.x) ||
            !Number.isFinite(pointer.y) ||
            isPressed && this._pressedVirtualButtons.has(clutterButton) ||
            !isPressed && !ownsPressedButton ||
            !cleanupOnly && (!normalEligibility || this._trustedEvent)) {
            this._returnResult(
                invocation, false, 'Protected button request rejected');
            return;
        }
        try {
            this._ensureVirtualPointer();
            if (cleanupOnly) {
                this._clearTrustedEvent();
                this._virtualPointer.notify_button(
                    Clutter.CURRENT_TIME, clutterButton,
                    Clutter.ButtonState.RELEASED);
                this._pressedVirtualButtons.delete(clutterButton);
                this._returnResult(
                    invocation, true,
                    'Protected button release cleanup requested');
                return;
            }
            const trustedEvent = {
                class: eventClass,
                x: pointer.x,
                y: pointer.y,
                button: clutterButton,
            };
            if (!this._activityPolicy.observePointer(
                trustedEvent, monotonicMilliseconds(), true))
                throw new Error('trusted button expectation was rejected');
            if (this._activityPolicy.publicState(
                monotonicMilliseconds()).expectation?.status === 'armed')
                this._scheduleExpectationTimeout();
            const sequence = this._beginVirtualInputDelivery(eventClass);
            this._armTrustedEvent({
                class: eventClass,
                button: clutterButton,
                callerId,
                sequence,
            });
            this._virtualPointer.notify_button(
                Clutter.CURRENT_TIME,
                clutterButton,
                isPressed
                    ? Clutter.ButtonState.PRESSED
                    : Clutter.ButtonState.RELEASED);
            if (isPressed)
                this._pressedVirtualButtons.set(clutterButton, callerId);
            else
                this._pressedVirtualButtons.delete(clutterButton);
            this._returnResult(
                invocation, true, `Protected ${eventClass} requested`);
        } catch (error) {
            // A failed release must retain ownership so teardown or a later
            // cleanup-only release can still unwind the virtual button.
            this._clearTrustedEvent();
            this._returnResult(
                invocation, false,
                `Protected button request failed: ${error.message}`);
        }
    }

    GetResumeShortcutAsync(_params, invocation) {
        this._returnResumeShortcut(invocation);
    }

    SetResumeShortcutAsync([value], invocation) {
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter) {
            this._returnResumeShortcut(invocation, 'locked');
            return;
        }
        const shortcut = parseResumeShortcut(value);
        if (!shortcut) {
            this._returnResumeShortcut(invocation, 'invalid');
            return;
        }
        if (this._resumeAccelerator && shortcut.label === this._resumeShortcut.label) {
            this._returnResumeShortcut(invocation);
            return;
        }
        const registration = this._registerResumeAccelerator(shortcut);
        if (!registration) {
            this._returnResumeShortcut(invocation, 'conflict');
            return;
        }
        if (!saveResumeShortcut(shortcut)) {
            this._unregisterResumeAccelerator(registration);
            this._returnResumeShortcut(invocation, 'save-failed');
            return;
        }

        const previous = this._resumeAccelerator;
        this._resumeAccelerator = registration;
        this._resumeShortcut = shortcut;
        this._unregisterResumeAccelerator(previous);
        this._returnResumeShortcut(invocation);
    }

    _returnResumeShortcut(invocation, error = '') {
        invocation.return_value(new GLib.Variant('(sbs)', [
            this._resumeShortcut.label, Boolean(this._resumeAccelerator), error,
        ]));
    }

    PresentHumanControlNotificationAsync(
        [pauseId, purposeCode, runtimeSessionMarker], invocation) {
        this._hydrateMatchingPersistedPause(
            pauseId, purposeCode, runtimeSessionMarker);
        if (!this._activityPolicy.authorizePauseCaller(
            pauseId, runtimeSessionMarker, invocation.get_sender(),
            purposeCode)) {
            this._returnResult(
                invocation, false, 'Human control notification rejected');
            return;
        }
        const result = this._presentPauseNotification(pauseId, purposeCode);
        if (result.ok) {
            this._activityPolicy.claimHydratedPausePresenter(
                pauseId, runtimeSessionMarker, invocation.get_sender(),
                purposeCode);
        }
        this._activityPolicy.recordNotificationDelivery(pauseId, result.ok);
        this._returnResult(invocation, result.ok, result.ok
            ? (result.created
                ? 'Human control notification presented'
                : 'Human control notification already presented')
            : 'Human control notification rejected');
    }

    RecoverHumanControlNotificationAsync(
        [pauseId, purposeCode, runtimeSessionMarker], invocation) {
        this._hydrateMatchingPersistedPause(
            pauseId, purposeCode, runtimeSessionMarker);
        if (!this._activityPolicy.authorizePauseNotification(
            pauseId, runtimeSessionMarker, purposeCode)) {
            this._returnResult(
                invocation, false, 'Human control notification recovery rejected');
            return;
        }
        const result = this._recoverPauseNotification(pauseId, purposeCode);
        this._activityPolicy.recordNotificationDelivery(pauseId, result.ok);
        this._returnResult(invocation, result.ok, result.ok
            ? (result.created
                ? 'Human control notification recovered'
                : 'A native human-control decision is already pending')
            : 'Human control notification recovery rejected');
    }

    _hydrateMatchingPersistedPause(
        pauseId, purposeCode, runtimeSessionMarker) {
        const persisted = loadTrustedPersistedPause(
            GLib.getenv('XDG_RUNTIME_DIR'));
        if (!persisted || persisted.pause_id !== pauseId ||
            persisted.purpose !== purposeCode ||
            persisted.session_marker !== runtimeSessionMarker)
            return false;
        return this._activityPolicy.hydratePersistedPause(persisted);
    }

    ConsumeHumanControlDecisionAsync(
        [pauseId, sessionMarker, runtimeSessionMarker], invocation) {
        const callerId = invocation.get_sender();
        if (!this._activityPolicy.authorizePauseCaller(
            pauseId, runtimeSessionMarker, callerId)) {
            this._returnJson(invocation, emptyDecision(
                this._sessionMarker, pauseId));
            return;
        }
        const decision = this._decisionPolicy.consume(pauseId, sessionMarker);
        decision.caller_authorized = true;
        if (decision.decision !== null) {
            this._activityPolicy.claimPauseCaller(
                pauseId, runtimeSessionMarker, callerId);
        }
        this._returnJson(invocation, decision);
    }

    _withWindow(windowId, invocation, allowedPurposes, action) {
        if (!this._guardWindowMutation(invocation, allowedPurposes))
            return;
        const requestedId = Number(windowId);
        const window = this._listMetaWindows().find(
            candidate => Number(candidate.get_id()) === requestedId);

        if (!window) {
            invocation.return_value(new GLib.Variant('(bs)', [
                false,
                `No window matched window_id ${requestedId}`,
            ]));
            return;
        }

        try {
            const message = action(window);
            invocation.return_value(new GLib.Variant('(bs)', [
                true,
                message,
            ]));
        } catch (error) {
            invocation.return_value(new GLib.Variant('(bs)', [
                false,
                `Window operation failed: ${error.message}`,
            ]));
        }
    }

    _returnJson(invocation, value) {
        invocation.return_value(new GLib.Variant('(s)', [
            JSON.stringify(value),
        ]));
    }

    _returnResult(invocation, ok, message) {
        invocation.return_value(new GLib.Variant('(bs)', [ok, message]));
    }

    _guardWindowMutation(invocation, allowedPurposes) {
        const eligibility = this._activityPolicy.mutationEligibility(
            invocation.get_sender(), allowedPurposes);
        if (eligibility.allowed)
            return true;
        this._returnResult(invocation, false, 'Window operation rejected');
        return false;
    }

    _onCapturedEvent(_actor, event) {
        const observed = capturedPointerEvent(event);
        if (!observed)
            return Clutter.EVENT_PROPAGATE;

        const nowMs = monotonicMilliseconds();
        const trustedEvent = this._trustedEvent;
        const sameTrustedSource = trustedEvent?.sourceDevice === null ||
            observed.source_device === trustedEvent?.sourceDevice;
        if (trustedEvent?.class === 'scroll' && observed.class === 'scroll' &&
            sameTrustedSource &&
            generatedScrollMatches(observed, trustedEvent.direction)) {
            trustedEvent.sourceDevice ??= observed.source_device;
            this._recordVirtualInputEcho(
                trustedEvent.sequence, observed.class, nowMs,
                observed.scroll_direction, observed.source_device);
        }
        const trustedButton = trustedEvent !== null &&
            (trustedEvent.class === 'button_press' ||
                trustedEvent.class === 'button_release') &&
            observed.class === trustedEvent.class &&
            observed.button === trustedEvent.button;
        const trusted = trustedEvent !== null &&
            nowMs <= trustedEvent.deadlineMs &&
            (observed.class === 'motion'
                ? observed.class === trustedEvent.class &&
                    observed.x === trustedEvent.x && observed.y === trustedEvent.y
                : trustedButton || observed.class === 'scroll' &&
                    observed.class === trustedEvent.class &&
                    sameTrustedSource &&
                    generatedScrollMatches(
                        observed, trustedEvent.direction));
        if (trusted) {
            if (observed.class !== 'scroll') {
                this._recordVirtualInputEcho(
                    trustedEvent.sequence, observed.class, nowMs,
                    null, observed.source_device);
            }
            if (observed.class !== 'scroll' ||
                observed.scroll_direction === trustedEvent.direction)
                this._clearTrustedEvent();
        }
        if (!trusted)
            this._activityPolicy.observePointer(observed, nowMs);
        if (this._activityPolicy.publicState(
            monotonicMilliseconds()).expectation?.status === 'armed')
            this._scheduleExpectationTimeout();
        else
            this._clearExpectationTimer();
        return Clutter.EVENT_PROPAGATE;
    }

    _ensureVirtualPointer() {
        this._virtualPointer ??= Clutter.get_default_backend()
            .get_default_seat()
            .create_virtual_device(Clutter.InputDeviceType.POINTER_DEVICE);
    }

    _beginVirtualInputDelivery(eventClass) {
        const sequence = ++this._virtualInputSequence;
        this._lastVirtualInputDelivery = {
            sequence,
            class: eventClass,
            requested_at_ms: monotonicMilliseconds(),
            echo_observed: false,
            echo_at_ms: null,
            echo_direction: null,
            echo_source_device: null,
            echo_count: 0,
        };
        return sequence;
    }

    _recordVirtualInputEcho(
        sequence, eventClass, nowMs, direction, sourceDevice) {
        const delivery = this._lastVirtualInputDelivery;
        if (delivery?.sequence !== sequence || delivery.class !== eventClass)
            return;
        delivery.echo_observed = true;
        delivery.echo_at_ms = nowMs;
        delivery.echo_direction = direction;
        delivery.echo_source_device = sourceDevice;
        delivery.echo_count += 1;
    }

    _armTrustedEvent(event) {
        this._trustedEvent = {
            ...event,
            deadlineMs: monotonicMilliseconds() +
                EXPECTED_SEQUENCE_TIMEOUT_MS,
        };
        this._trustedEventTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            EXPECTED_SEQUENCE_TIMEOUT_MS + 1,
            () => {
                this._trustedEventTimerId = 0;
                this._trustedEvent = null;
                return GLib.SOURCE_REMOVE;
            });
    }

    _clearTrustedEvent() {
        if (this._trustedEventTimerId) {
            GLib.source_remove(this._trustedEventTimerId);
            this._trustedEventTimerId = 0;
        }
        this._trustedEvent = null;
    }

    _onFocusWindowChanged() {
        this._activityPolicy.observeFocus(
            this._currentFocus(), monotonicMilliseconds());
        if (!this._activityPolicy.publicState(
            monotonicMilliseconds()).focus_expectation)
            this._clearFocusExpectationTimer();
        if (this._activityPolicy.publicState(
            monotonicMilliseconds()).expectation?.status !== 'armed')
            this._clearExpectationTimer();
    }

    _currentFocus() {
        const window = global.display.focus_window;
        return {
            window_id: window ? Number(window.get_id()) : null,
            pid: window ? Number(window.get_pid?.()) : null,
        };
    }

    _pollPointerPosition() {
        try {
            const [x, y, modifiers] = global.get_pointer();
            this._sampledPointer = {x, y};
            this._activityPolicy.observePointerPosition(x, y);
            const trustedEvent = this._trustedEvent;
            const trustedButton = trustedEvent !== null &&
                (trustedEvent.class === 'button_press' ||
                    trustedEvent.class === 'button_release') &&
                this._activityPolicy.mutationEligibility(
                    trustedEvent.callerId, ['pointer_click']).allowed;
            const buttonMask = trustedButton
                ? pointerButtonMask(trustedEvent.button)
                : null;
            const pressed = buttonMask === null
                ? null
                : (Number(modifiers) & buttonMask) !== 0;
            const expectedPressed = trustedEvent?.class === 'button_press';
            if (pressed !== null && pressed === expectedPressed) {
                this._recordVirtualInputEcho(
                    trustedEvent.sequence, trustedEvent.class,
                    monotonicMilliseconds(), null,
                    'compositor-button-state');
                this._clearTrustedEvent();
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    _scheduleExpectationTimeout() {
        this._clearExpectationTimer();
        this._expectationTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            EXPECTED_SEQUENCE_TIMEOUT_MS + 1,
            () => {
                this._expectationTimerId = 0;
                this._activityPolicy.tick(monotonicMilliseconds());
                return GLib.SOURCE_REMOVE;
            });
    }

    _clearExpectationTimer() {
        if (!this._expectationTimerId)
            return;
        GLib.source_remove(this._expectationTimerId);
        this._expectationTimerId = 0;
    }

    _scheduleFocusExpectationTimeout() {
        this._clearFocusExpectationTimer();
        this._focusExpectationTimerId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT,
            EXPECTED_SEQUENCE_TIMEOUT_MS + 1,
            () => {
                this._focusExpectationTimerId = 0;
                this._activityPolicy.tick(monotonicMilliseconds());
                return GLib.SOURCE_REMOVE;
            });
    }

    _clearFocusExpectationTimer() {
        if (!this._focusExpectationTimerId)
            return;
        GLib.source_remove(this._focusExpectationTimerId);
        this._focusExpectationTimerId = 0;
    }

    _registerResumeAccelerator(shortcut) {
        let action = Meta.KeyBindingAction.NONE;
        let signal = 0;
        try {
            action = global.display.grab_accelerator(
                shortcut.accelerator, Meta.KeyBindingFlags.IGNORE_AUTOREPEAT);
            if (action !== Meta.KeyBindingAction.NONE) {
                const name = Meta.external_binding_name_for_action(action);
                signal = global.display.connect('accelerator-activated',
                    (_display, activatedAction) => {
                        if (activatedAction === action && this._resumeAccelerator?.action === action)
                            this._resumeFromShortcut();
                    });
                Main.wm.allowKeybinding(name,
                    Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW);
                return {action, signal, name};
            }
        } catch (_) {
            if (signal)
                global.display.disconnect(signal);
            if (action !== Meta.KeyBindingAction.NONE)
                global.display.ungrab_accelerator(action);
        }
        log('Codex Computer Use could not register its native resume shortcut');
        return null;
    }

    _unregisterResumeAccelerator(registration) {
        if (!registration)
            return;
        const {action, signal, name} = registration;
        global.display.disconnect(signal);
        Main.wm.allowKeybinding(name, Shell.ActionMode.NONE);
        global.display.ungrab_accelerator(action);
    }

    _resumeFromShortcut() {
        if (Main.sessionMode.isLocked || Main.sessionMode.isGreeter)
            return;
        const pause = loadTrustedPersistedPause(GLib.getenv('XDG_RUNTIME_DIR'));
        if (!pause)
            return;

        this._activityPolicy.hydratePersistedPause(pause);
        if (!this._activityPolicy.authorizePauseNotification(
            pause.pause_id, pause.session_marker, pause.purpose))
            return;

        if (this._decisionPolicy.recordNativeResume(pause.pause_id)) {
            this._notifications.get(pause.pause_id)?.destroy(
                MessageTray.NotificationDestroyedReason.DISMISSED);
        }
    }

    _createNotificationSource(pauseId) {
        const source = new MessageTray.Source({
            title: 'Codex Computer Use',
            iconName: 'dialog-warning-symbolic',
        });
        source.connect('destroy', () => {
            if (this._notificationSources.get(pauseId) === source)
                this._notificationSources.delete(pauseId);
        });
        Main.messageTray.add(source);
        this._notificationSources.set(pauseId, source);
        return source;
    }

    _presentPauseNotification(pauseId, purposeCode) {
        let presentation = null;
        try {
            presentation = this._decisionPolicy.present(
                pauseId, purposeCode);
            if (!presentation.created &&
                !this._notifications.has(pauseId)) {
                // A source teardown can race its notification destroy signal.
                // Repair only the missing object here; never churn a still-live
                // notification during ordinary status polling.
                this._decisionPolicy.recordDismissed(pauseId);
                this._notificationSources.get(pauseId)?.destroy(
                    MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
                presentation = this._decisionPolicy.present(
                    pauseId, purposeCode);
            }
            if (presentation.created) {
                this._showHumanControlNotification(
                    pauseId, presentation.purpose_label,
                    presentation.allow_sound);
            }
            return {ok: true, created: presentation.created};
        } catch (_) {
            if (presentation?.created) {
                this._decisionPolicy.recordDismissed(pauseId);
                this._notificationSources.get(pauseId)?.destroy(
                    MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
            }
            return {ok: false, created: false};
        }
    }

    _recoverPauseNotification(pauseId, purposeCode) {
        let presentation = null;
        try {
            presentation = this._decisionPolicy.present(
                pauseId, purposeCode);
            if (!presentation.created) {
                // Recovery is explicit and one-shot. Recreate the same resident
                // surface without replaying sound or changing pause identity.
                this._decisionPolicy.recordDismissed(pauseId);
                this._notifications.get(pauseId)?.destroy(
                    MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
                this._notificationSources.get(pauseId)?.destroy(
                    MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
                presentation = this._decisionPolicy.present(
                    pauseId, purposeCode);
            }
            if (presentation.created) {
                this._showHumanControlNotification(
                    pauseId, presentation.purpose_label,
                    presentation.allow_sound);
            }
            return {ok: true, created: presentation.created};
        } catch (_) {
            if (presentation?.created) {
                this._decisionPolicy.recordDismissed(pauseId);
                this._notificationSources.get(pauseId)?.destroy(
                    MessageTray.NotificationDestroyedReason.SOURCE_CLOSED);
            }
            return {ok: false, created: false};
        }
    }

    _showHumanControlNotification(pauseId, purposeLabel, allowSound) {
        const source = this._createNotificationSource(pauseId);
        const shortcutHint = this._resumeAccelerator
            ? ` You can also press ${this._resumeShortcut.label} to resume.`
            : '';
        const notificationParams = {
            source,
            title: 'Computer Use paused',
            body: `The agent needs mouse control to ${purposeLabel}. ` +
                'Are you done using the mouse?' + shortcutHint,
            iconName: 'dialog-warning-symbolic',
            urgency: MessageTray.Urgency.CRITICAL,
            resident: true,
            forFeedback: true,
            isTransient: false,
            acknowledged: false,
        };
        const notification = new MessageTray.Notification(notificationParams);
        notification.addAction('Resume Computer Use', () => {
            if (this._decisionPolicy.recordResume(pauseId)) {
                notification.destroy(
                    MessageTray.NotificationDestroyedReason.DISMISSED);
            }
        });
        notification.addAction('Keep control', () => {
            if (this._decisionPolicy.recordKeepControl(pauseId)) {
                notification.body = 'You have control. Select Resume Computer Use when you are ready.' +
                    shortcutHint;
                notification.acknowledged = true;
            }
        });
        notification.connect('destroy', () => {
            this._decisionPolicy.recordDismissed(pauseId);
            this._notifications.delete(pauseId);
        });
        this._notifications.set(pauseId, notification);
        source.addNotification(notification);
        if (allowSound && source.policy.enableSound)
            playHumanControlWarningSound();
    }

    _listWindows() {
        return this._listMetaWindows()
            .map(window => this._windowInfo(window))
            .filter(window => window !== null);
    }

    _listMetaWindows() {
        return global.get_window_actors()
            .map(actor => actor.meta_window)
            .filter(window => window && !window.is_override_redirect?.())
            .filter(window => window.get_window_type?.() !== Meta.WindowType.DESKTOP);
    }

    _windowInfo(window) {
        if (!window)
            return null;

        const app = Shell.WindowTracker.get_default().get_window_app(window);
        const rect = window.get_frame_rect();
        // The whole surface, with the shadow a client draws around its frame.
        const buffer = window.get_buffer_rect();
        const workspace = window.get_workspace?.();

        return {
            window_id: Number(window.get_id()),
            title: window.get_title?.() ?? null,
            app_id: app?.get_id?.() ?? null,
            wm_class: window.get_wm_class?.() ?? null,
            pid: window.get_pid?.() ?? null,
            bounds: rect ? {
                x: rect.x,
                y: rect.y,
                width: rect.width,
                height: rect.height,
            } : null,
            buffer_bounds: buffer ? {
                x: buffer.x,
                y: buffer.y,
                width: buffer.width,
                height: buffer.height,
            } : null,
            workspace: workspace?.index?.() ?? null,
            on_active_workspace: window.located_on_workspace?.(global.workspace_manager.get_active_workspace()) ?? true,
            focused: global.display.focus_window === window && !Main.overview.visible,
            hidden: window.minimized ?? false,
            client_type: clientTypeName(window.get_client_type?.()),
            backend: BACKEND,
        };
    }

    _isAllowedScreenshotPath(path) {
        if (!path.endsWith('.png'))
            return false;

        const canonicalPath = GLib.canonicalize_filename(path, null);
        const tmpDir = GLib.canonicalize_filename(GLib.get_tmp_dir(), null);
        const parent = GLib.path_get_dirname(canonicalPath);
        if (GLib.path_get_basename(canonicalPath) === 'screen.png' &&
            /^cul-extension-shot-[0-9]+-[0-9a-f]{16}$/.test(GLib.path_get_basename(parent))) {
            const base = GLib.path_get_dirname(parent);
            const runtimeDir = GLib.canonicalize_filename(GLib.get_user_runtime_dir(), null);
            if (base !== runtimeDir && base !== tmpDir)
                return false;

            const directory = Gio.File.new_for_path(parent);
            return directory.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null) ===
                Gio.FileType.DIRECTORY;
        }
        if (parent !== tmpDir)
            return false;

        const basename = GLib.path_get_basename(canonicalPath);
        return basename.startsWith('computer-use-linux-gnome-extension-');
    }
});

function emptyDecision(sessionMarker, pauseId) {
    return {
        session_marker: sessionMarker,
        pause_id: pauseId,
        decision: null,
        resume_token: null,
        caller_authorized: false,
    };
}

function dbusUniqueNameHasOwner(uniqueName) {
    if (typeof uniqueName !== 'string' || !uniqueName.startsWith(':'))
        return true;
    try {
        const reply = Gio.DBus.session.call_sync(
            'org.freedesktop.DBus',
            '/org/freedesktop/DBus',
            'org.freedesktop.DBus',
            'NameHasOwner',
            new GLib.Variant('(s)', [uniqueName]),
            new GLib.VariantType('(b)'),
            Gio.DBusCallFlags.NONE,
            -1,
            null);
        return reply.deep_unpack()[0] === true;
    } catch (_) {
        return true;
    }
}

function monotonicMilliseconds() {
    return Math.floor(GLib.get_monotonic_time() / 1_000);
}

function scrollContinuousDelta(direction) {
    switch (direction) {
    case 'up':
        return {x: 0, y: -10};
    case 'down':
        return {x: 0, y: 10};
    case 'left':
        return {x: -10, y: 0};
    case 'right':
        return {x: 10, y: 0};
    default:
        return null;
    }
}

function pointerButtonMask(button) {
    switch (Number(button)) {
    case 1:
        return Number(Clutter.ModifierType.BUTTON1_MASK);
    case 2:
        return Number(Clutter.ModifierType.BUTTON2_MASK);
    case 3:
        return Number(Clutter.ModifierType.BUTTON3_MASK);
    default:
        return null;
    }
}

function generatedScrollMatches(observed, direction) {
    if (observed.scroll_direction === direction)
        return true;
    if (observed.scroll_direction !== null)
        return false;
    switch (direction) {
    case 'up':
        return observed.scroll_delta_y < 0;
    case 'down':
        return observed.scroll_delta_y > 0;
    case 'left':
        return observed.scroll_delta_x < 0;
    case 'right':
        return observed.scroll_delta_x > 0;
    default:
        return false;
    }
}

function scrollDirectionName(value) {
    switch (value) {
    case Clutter.ScrollDirection.UP:
        return 'up';
    case Clutter.ScrollDirection.DOWN:
        return 'down';
    case Clutter.ScrollDirection.LEFT:
        return 'left';
    case Clutter.ScrollDirection.RIGHT:
        return 'right';
    default:
        return null;
    }
}

function capturedPointerEvent(event) {
    const eventType = event.type();
    let eventClass = null;
    let pointerRelated = true;
    if (eventType === Clutter.EventType.MOTION)
        eventClass = 'motion';
    else if (eventType === Clutter.EventType.BUTTON_PRESS)
        eventClass = 'button_press';
    else if (eventType === Clutter.EventType.BUTTON_RELEASE)
        eventClass = 'button_release';
    else if (eventType === Clutter.EventType.SCROLL)
        eventClass = 'scroll';
    else if (![
        Clutter.EventType.TOUCH_BEGIN,
        Clutter.EventType.TOUCH_UPDATE,
        Clutter.EventType.TOUCH_END,
        Clutter.EventType.TOUCH_CANCEL,
    ].includes(eventType))
        pointerRelated = false;

    if (!pointerRelated)
        return null;

    const [x, y] = event.get_coords();
    const device = event.get_source_device?.() ?? event.get_device?.();
    const sourceDevice = device?.get_device_name?.() ??
        device?.get_name?.() ?? null;
    let scrollDeltaX = null;
    let scrollDeltaY = null;
    if (eventClass === 'scroll') {
        try {
            [scrollDeltaX, scrollDeltaY] = event.get_scroll_delta();
        } catch (_) {}
    }
    return {
        class: eventClass,
        x,
        y,
        scroll_direction: eventClass === 'scroll'
            ? scrollDirectionName(event.get_scroll_direction())
            : null,
        scroll_delta_x: scrollDeltaX,
        scroll_delta_y: scrollDeltaY,
        button: eventClass === 'button_press' ||
            eventClass === 'button_release'
            ? Number(event.get_button())
            : null,
        source_device: sourceDevice,
    };
}

function clientTypeName(value) {
    if (value === undefined || value === null)
        return null;
    if (value === Meta.WindowClientType.WAYLAND)
        return 'wayland';
    if (value === Meta.WindowClientType.X11)
        return 'x11';
    return 'unknown';
}

// GNOME has no layer-shell. These actors share the same event and capture
// protocol through the native indicator helper. All input stays with the app.
class ActivityIndicator {
    constructor() {
        this._root = new St.Widget({reactive: false, can_focus: false,
            layout_manager: new Clutter.FixedLayout(), visible: false});
        const chrome = {trackFullscreen: false};
        if (Number(Config.PACKAGE_VERSION.split('.')[0]) < 50)
            chrome.affectsInputRegion = false;
        Main.layoutManager.addChrome(this._root, chrome);
        this._pill = new St.Label({reactive: false, can_focus: false,
            style: 'background-color: rgba(20, 23, 30, 0.96); color: #f6f7fa; ' +
                'border-radius: 24px; padding: 11px 18px; font-size: 14px; font-weight: 600;'});
        this._bubble = new St.Label({reactive: false, can_focus: false,
            style: 'background-color: rgba(20, 23, 30, 0.96); color: #f6f7fa; ' +
                'border-radius: 10px; padding: 8px 12px; font-size: 13px; font-family: monospace;'});
        this._cursor = new St.DrawingArea({width: 112, height: 112,
            reactive: false, can_focus: false});
        this._cursor.connect('repaint', () => this._drawCursor());
        this._pulse = new St.DrawingArea({width: 112, height: 112, reactive: false, can_focus: false, visible: false});
        this._pulse.set_pivot_point(0.5, 0.5);
        this._pulse.connect('repaint', () => {
            const cr = this._pulse.get_context();
            const [r, g, b] = this._color ?? [0.3, 0.6, 1];
            cr.arc(56, 56, 34, 0, Math.PI * 2);
            cr.setSourceRGBA(r, g, b, 1); cr.setLineWidth(2); cr.stroke(); cr.$dispose();
        });
        this._root.add_child(this._pulse);
        this._root.add_child(this._pill);
        this._root.add_child(this._bubble);
        this._root.add_child(this._cursor);
        this._edges = [];
        this._sources = new Set();
        this._hiddenAt = -Infinity;
        this._event = null;
        this._owner = null;
        this._point = null;
        this._monitorSignal = Main.layoutManager.connect('monitors-changed', () => {
            this._rebuildEdges();
            if (this._event)
                this._layout(this._event, false);
        });
        this._ownerSignal = Gio.DBus.session.signal_subscribe('org.freedesktop.DBus',
            'org.freedesktop.DBus', 'NameOwnerChanged', '/org/freedesktop/DBus',
            null, Gio.DBusSignalFlags.NONE, (_connection, _sender, _path, _iface, _signal, params) => {
                const [name, , owner] = params.deep_unpack();
                if (name === this._owner && !owner)
                    this.hide();
            });
        this._rebuildEdges();
    }

    _now() { return GLib.get_monotonic_time() / 1000; }

    _later(ms, callback) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.max(1, Math.ceil(ms)), () => {
            this._sources.delete(id);
            callback();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
    }

    _clearTimers() {
        for (const id of this._sources)
            GLib.Source.remove(id);
        this._sources.clear();
    }

    _rebuildEdges() {
        for (const edge of this._edges)
            edge.destroy();
        this._edges = [];
        this._root.set_size(global.stage.width, global.stage.height);
        for (const monitor of Main.layoutManager.monitors) {
            const {x, y, width, height} = monitor;
            for (const [index, [ex, ey, ew, eh]] of [
                [x, y, width, 26], [x, y + height - 26, width, 26],
                [x, y, 26, height], [x + width - 26, y, 26, height]].entries()) {
                const edge = new St.Widget({x: ex, y: ey, width: ew, height: eh,
                    reactive: false, can_focus: false,
                    style: this._edgeStyle(index)});
                edge._direction = index;
                this._root.insert_child_at_index(edge, 0);
                this._edges.push(edge);
            }
        }
    }

    _edgeStyle(index) {
        const [r, g, b] = (this._color ?? [0.3, 0.6, 1]).map(v => Math.round(v * 255));
        const color = `rgba(${r}, ${g}, ${b}, 0.35)`;
        const start = index === 1 || index === 3 ? 'transparent' : color;
        const end = index === 1 || index === 3 ? color : 'transparent';
        return `background-gradient-direction: ${index < 2 ? 'vertical' : 'horizontal'}; ` +
            `background-gradient-start: ${start}; background-gradient-end: ${end};`;
    }

    _clickPulse(point) {
        this._pulse.remove_all_transitions();
        this._pulse.set_position(point[0] - 56, point[1] - 56);
        this._pulse.set_scale(0.3, 0.3);
        this._pulse.opacity = 230;
        this._pulse.queue_repaint();
        this._pulse.show();
        this._pulse.ease({scale_x: 1, scale_y: 1, opacity: 0, duration: 450,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC, onComplete: () => this._pulse.hide()});
    }

    _logicalPoint(event) {
        if (!Number.isFinite(event.x) || !Number.isFinite(event.y))
            return this._point;
        const monitors = Main.layoutManager.monitors;
        if (!monitors.length)
            return null;
        const left = Math.min(...monitors.map(m => m.x));
        const top = Math.min(...monitors.map(m => m.y));
        const right = Math.max(...monitors.map(m => m.x + m.width));
        const bottom = Math.max(...monitors.map(m => m.y + m.height));
        const [width, height] = event.space ?? [0, 0];
        if (width > 0 && height > 0)
            return [left + event.x * (right - left) / width,
                top + event.y * (bottom - top) / height];
        return [event.x, event.y];
    }

    _layout(event, animate) {
        const point = this._logicalPoint(event);
        const monitor = Main.layoutManager.monitors.find(m => point &&
            point[0] >= m.x && point[0] < m.x + m.width &&
            point[1] >= m.y && point[1] < m.y + m.height) ?? Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const pillWidth = Math.min(560, monitor.width - 32);
        this._pill.set_width(pillWidth);
        this._pill.set_position(monitor.x + (monitor.width - pillWidth) / 2, monitor.y + 34);
        if (point) {
            if (!this._point)
                this._cursor.set_position(point[0] + 34, point[1] + 64);
            this._cursor.remove_all_transitions();
            if (animate) {
                this._cursor.ease({x: point[0] - 56, y: point[1] - 56, duration: 320,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                    onComplete: () => {
                        if (Number.isFinite(event.x) && Number.isFinite(event.y) &&
                            (event.tool === 'click' || event.tool === 'drag'))
                            this._clickPulse(point);
                    }});
            } else {
                this._cursor.set_position(point[0] - 56, point[1] - 56);
            }
            this._cursor.show();
            this._bubble.set_position(
                Math.max(monitor.x + 8, Math.min(point[0] + 18, monitor.x + monitor.width - 460)),
                Math.max(monitor.y + 8, Math.min(point[1] + 22, monitor.y + monitor.height - 70)));
        } else {
            this._cursor.hide();
            this._bubble.set_position(monitor.x + (monitor.width - 460) / 2, monitor.y + 98);
        }
        this._point = point;
    }

    show(event, ageMs, owner) {
        if (!event || typeof event.tool !== 'string' || !event.tool)
            throw new Error('Indicator action must name a tool');
        if (event.space !== undefined && (!Array.isArray(event.space) || event.space.length !== 2 ||
            !event.space.every(n => Number.isFinite(n) && n > 0)))
            throw new Error('Indicator coordinate space must contain positive dimensions');
        if (event.keys !== undefined && (!Array.isArray(event.keys) ||
            !event.keys.every(key => typeof key === 'string')))
            throw new Error('Indicator keys must be strings');
        if (event.text !== undefined && typeof event.text !== 'string')
            throw new Error('Indicator text must be a string');
        for (const key of ['x', 'y']) {
            if (event[key] !== undefined && !Number.isFinite(event[key]))
                throw new Error('Indicator coordinates must be finite');
        }
        this._clearTimers();
        this._event = event;
        this._owner = owner;
        this._root.remove_all_transitions();
        this._root.opacity = 255;
        if (ageMs >= 8000) {
            this.hide();
            return;
        }
        const name = typeof event.agent === 'string' ? event.agent.slice(0, 96) : 'Agent';
        this._pill.text = `●  ${name} is using your computer · ${event.tool}`;
        this._bubble.text = Array.isArray(event.keys) && event.keys.length
            ? event.keys.join(' + ') : event.text ?? '';
        this._bubble.visible = !!this._bubble.text && ageMs < 2200;
        const colors = {claude: '#e08a67', codex: '#4c9dff', opencode: '#8bd47e',
            gemini: '#a8b4f8', antigravity: '#a8b4f8', hermes: '#caa2ff',
            pi: '#c08cf0', cursor: '#b7d1aa', goose: '#c5aa79'};
        const hex = colors[name.toLowerCase()] ?? '#9b8cff';
        this._color = [1, 3, 5].map(offset => parseInt(hex.slice(offset, offset + 2), 16) / 255);
        for (const edge of this._edges)
            edge.set_style(this._edgeStyle(edge._direction));
        this._layout(event, ageMs === 0);
        this._cursor.queue_repaint();
        this._root.show();
        if (this._bubble.visible)
            this._later(Math.max(1, 2200 - ageMs), () => this._bubble.hide());
        this._later(8000 - ageMs, () => {
            this._root.ease({opacity: 0, duration: 350,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD, onComplete: () => this.hide()});
        });
    }

    _drawCursor() {
        const cr = this._cursor.get_context();
        if (!cr)
            return;
        const [r, g, b] = this._color ?? [0.3, 0.6, 1];
        cr.moveTo(56, 56);
        cr.lineTo(63, 77);
        cr.lineTo(68, 68);
        cr.lineTo(78, 64);
        cr.closePath();
        cr.setSourceRGBA(r, g, b, 1);
        cr.fillPreserve();
        cr.setSourceRGBA(1, 1, 1, 1);
        cr.setLineWidth(2);
        cr.stroke();
        cr.$dispose();
    }

    hide() {
        const shown = this._root.visible || this._now() - this._hiddenAt < 120;
        this._clearTimers();
        this._root.remove_all_transitions();
        this._cursor.remove_all_transitions();
        this._pulse.remove_all_transitions();
        this._pulse.hide();
        if (this._root.visible)
            this._hiddenAt = this._now();
        this._root.hide();
        return shown;
    }

    state() {
        return {visible: this._root.visible, opacity: this._root.opacity,
            reactive: this._root.reactive, can_focus: this._root.can_focus,
            agent: this._event?.agent ?? null, tool: this._event?.tool ?? null,
            text: this._bubble.text, point: this._point,
            pointer: global.get_pointer().slice(0, 2),
            focused_pid: global.display.focus_window?.get_pid() ?? null,
            overview: Main.overview.visible,
            color: this._color ?? null};
    }

    destroy() {
        this.hide();
        Main.layoutManager.disconnect(this._monitorSignal);
        Gio.DBus.session.signal_unsubscribe(this._ownerSignal);
        Main.layoutManager.removeChrome(this._root);
        this._root.destroy();
    }
}

export default class CodexWindowControlExtension extends Extension {
    enable() {
        this._dbusServer = new WindowControlDBus();
    }

    disable() {
        this._dbusServer?.destroy();
        this._dbusServer = null;
    }
}
