export const EXPECTED_POINTER_DEVICE =
    'codex-computer-use-linux absolute pointer';
export const EXPECTED_PORTAL_POINTER_AUTHORITY =
    'xdg-desktop-portal.RemoteDesktop';
export const EXPECTED_SEQUENCE_TIMEOUT_MS = 250;
export const INPUT_MONITOR_SCOPE = 'pointer_and_focus_only';
export const EXTENSION_CONTRACT_VERSION =
    'computer-use-gnome-alpha118-resume-shortcut-v2';

export const PURPOSE_LABELS = Object.freeze({
    fresh_task_bootstrap: 'create and submit a fresh Codex task',
    semantic_app_action: 'perform an exact application action',
    pointer_click: 'click an exact on-screen target',
    pointer_scroll: 'scroll an exact on-screen target',
    pointer_drag: 'drag an exact on-screen target',
    window_management: 'manage an exact application window',
    non_enter_key_chord: 'send a non-Enter keyboard shortcut',
    screenshot_capture: 'capture the requested application view',
    appshot_capture: 'attach the user-requested application view',
    bulk_text_insert: 'commit one target-owned bulk text edit',
});

const POINTER_EVENT_CLASSES = new Set([
    'motion',
    'button_press',
    'button_release',
    'scroll',
]);
const PAUSE_REASONS = new Set([
    'human_input_detected',
    'input_ownership_ambiguous',
    'input_monitoring_unavailable',
]);
const SYNTHETIC_SCROLL_SOURCE_DEVICES = new Set([
    EXPECTED_PORTAL_POINTER_AUTHORITY,
]);

const IDENTIFIER_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/;

function validIdentifier(value) {
    return typeof value === 'string' && IDENTIFIER_PATTERN.test(value);
}

function sameFocus(left, right) {
    return left.window_id === right.window_id && left.pid === right.pid;
}

function normalizeFocus(focus) {
    const windowId = focus?.window_id;
    const pid = focus?.pid;
    return {
        window_id: typeof windowId === 'number' &&
            Number.isSafeInteger(windowId) && windowId >= 0
            ? windowId
            : null,
        pid: typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0
            ? pid
            : null,
    };
}

function normalizeCoordinate(value) {
    if (typeof value !== 'number' || !Number.isFinite(value))
        throw new Error('pointer coordinates must be finite numbers');
    return value;
}

function normalizeExpectedEvent(event) {
    if (!event || typeof event !== 'object' || Array.isArray(event))
        throw new Error('each expected pointer event must be an object');

    const eventClass = String(event.class ?? '');
    if (!POINTER_EVENT_CLASSES.has(eventClass))
        throw new Error('expected pointer event class is unsupported');

    const normalized = {
        class: eventClass,
        x: normalizeCoordinate(event.x),
        y: normalizeCoordinate(event.y),
        button: null,
        scroll_direction: null,
    };

    if (eventClass === 'button_press' || eventClass === 'button_release') {
        const button = Number(event.button);
        if (!Number.isSafeInteger(button) || button < 1 || button > 32)
            throw new Error('button events require a valid button number');
        normalized.button = button;
    } else if (event.button !== undefined && event.button !== null) {
        throw new Error('only button events may declare a button number');
    }

    if (eventClass === 'scroll') {
        const direction = String(event.scroll_direction ?? '');
        if (!['up', 'down', 'left', 'right'].includes(direction))
            throw new Error('scroll events require a valid direction');
        normalized.scroll_direction = direction;
    } else if (event.scroll_direction !== undefined &&
        event.scroll_direction !== null) {
        throw new Error('only scroll events may declare a direction');
    }

    const allowedKeys = new Set([
        'class', 'x', 'y', 'button', 'scroll_direction',
    ]);
    if (Object.keys(event).some(key => !allowedKeys.has(key)))
        throw new Error('expected pointer event contains an unsupported field');

    return normalized;
}

export function validateExpectedSequence(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('expected sequence must be an object');
    if (Object.keys(value).some(key => key !== 'events'))
        throw new Error('expected sequence contains an unsupported field');
    if (!Array.isArray(value.events) || value.events.length < 1 ||
        value.events.length > 64)
        throw new Error('expected sequence must contain between 1 and 64 events');

    return {events: value.events.map(normalizeExpectedEvent)};
}

export function validateHydratedPauseRecord(value) {
    const expectedKeys = [
        'created_at_wall_ms',
        'pause_id',
        'purpose',
        'reason',
        'schema_version',
        'session_marker',
        'source_generation',
    ];
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        JSON.stringify(Object.keys(value).sort()) !== JSON.stringify(expectedKeys))
        throw new Error('pause record fields are invalid');
    if (value.schema_version !== 1 ||
        !PAUSE_REASONS.has(value.reason) ||
        !validIdentifier(value.pause_id) ||
        !validIdentifier(value.session_marker) ||
        !Object.hasOwn(PURPOSE_LABELS, value.purpose) ||
        !Number.isSafeInteger(value.created_at_wall_ms) ||
        value.created_at_wall_ms < 0 ||
        !Number.isSafeInteger(value.source_generation) ||
        value.source_generation < 0)
        throw new Error('pause record values are invalid');
    return {
        schema_version: 1,
        pause_id: value.pause_id,
        reason: value.reason,
        purpose: value.purpose,
        created_at_wall_ms: value.created_at_wall_ms,
        session_marker: value.session_marker,
        source_generation: value.source_generation,
    };
}

function normalizedObservedEvent(event) {
    const eventClass = String(event?.class ?? '');
    if (!POINTER_EVENT_CLASSES.has(eventClass))
        return null;

    const x = event?.x;
    const y = event?.y;
    if (typeof x !== 'number' || !Number.isFinite(x) ||
        typeof y !== 'number' || !Number.isFinite(y))
        return null;

    const button = eventClass === 'button_press' ||
        eventClass === 'button_release'
        ? Number(event?.button)
        : null;
    if (button !== null && (!Number.isSafeInteger(button) || button < 1))
        return null;

    const scrollDirection = eventClass === 'scroll'
        ? String(event?.scroll_direction ?? '')
        : null;
    if (eventClass === 'scroll' &&
        !['up', 'down', 'left', 'right'].includes(scrollDirection))
        return null;

    return {
        class: eventClass,
        x,
        y,
        button,
        scroll_direction: scrollDirection,
    };
}

function eventsMatch(expected, observed) {
    return expected.class === observed.class &&
        expected.x === observed.x &&
        expected.y === observed.y &&
        expected.button === observed.button &&
        expected.scroll_direction === observed.scroll_direction;
}

export class ActivityPolicy {
    constructor(sessionMarker, callbacks = {}) {
        if (!validIdentifier(sessionMarker))
            throw new Error('session marker is invalid');

        this._sessionMarker = sessionMarker;
        this._pauseIdFactory = callbacks.pauseIdFactory ?? (() => {
            throw new Error('pause identifier factory is unavailable');
        });
        this._authorizationIdFactory = callbacks.authorizationIdFactory ??
            this._pauseIdFactory;
        this._wallClockMs = callbacks.wallClockMs ?? (() => Date.now());
        this._persistPause = callbacks.persistPause ?? (() => ({persisted: false}));
        this._presentNotification = callbacks.presentNotification ?? (() => false);
        this._pauseFilePresent = callbacks.pauseFilePresent ?? (() => true);
        this._clearedPauseRecord = callbacks.clearedPauseRecord ?? (() => null);
        this._takeResumeAuthorization =
            callbacks.takeResumeAuthorization ?? (() => false);
        this._callerIsAlive = callbacks.callerIsAlive ?? (() => true);
        this._unexpectedGeneration = 0;
        this._pointer = {x: null, y: null};
        this._focus = {window_id: null, pid: null};
        this._expectation = null;
        this._syntheticScroll = null;
        this._focusExpectation = null;
        this._lastReason = null;
        this._activeLeaseId = null;
        this._activeCallerId = null;
        this._activePurposeCode = null;
        this._runtimeSessionMarker = null;
        this._takeoverLatched = false;
        this._pauseId = null;
        this._pausePersisted = false;
        this._notificationDelivery = 'not_attempted';
        this._latchedPurposeCode = null;
        this._latchedRuntimeSessionMarker = null;
        this._latchedCallerId = null;
        this._hydratedUnboundPause = false;
    }

    hydratePersistedPause(value) {
        if (this._activeLeaseId || this._takeoverLatched)
            return false;
        let pause;
        try {
            pause = validateHydratedPauseRecord(value);
        } catch (_) {
            return false;
        }
        this._takeoverLatched = true;
        this._pauseId = pause.pause_id;
        this._pausePersisted = true;
        this._notificationDelivery = 'not_attempted';
        this._latchedPurposeCode = pause.purpose;
        this._latchedRuntimeSessionMarker = pause.session_marker;
        this._latchedCallerId = null;
        this._hydratedUnboundPause = true;
        this._unexpectedGeneration = pause.source_generation;
        this._lastReason = pause.reason;
        return true;
    }

    beginInputLease(leaseId, purposeCode, runtimeSessionMarker, callerId) {
        if (!validIdentifier(leaseId) ||
            !validIdentifier(runtimeSessionMarker) ||
            !validIdentifier(callerId) ||
            !Object.hasOwn(PURPOSE_LABELS, purposeCode))
            return {ok: false, status: 'rejected'};
        this._reconcileOrphanedTakeover();
        if (this._activeLeaseId) {
            if (leaseId === this._activeLeaseId)
                return {ok: false, status: 'lease_already_active'};
            if (this._takeoverLatched)
                return {ok: false, status: 'takeover_latched'};
            if (runtimeSessionMarker !== this._runtimeSessionMarker)
                return {ok: false, status: 'runtime_session_mismatch'};
            if (callerId !== this._activeCallerId &&
                this._isCallerAlive(this._activeCallerId))
                return {ok: false, status: 'lease_owned_by_live_caller'};
            if (this._pausePathBlocksInput())
                return {ok: false, status: 'pause_present'};
            this._expectation = null;
            this._syntheticScroll = null;
            this._focusExpectation = null;
            this._activeLeaseId = leaseId;
            this._activeCallerId = callerId;
            this._activePurposeCode = purposeCode;
            return {ok: true, status: 'replaced_stale_lease'};
        }

        if (this._takeoverLatched) {
            const callerChanged = callerId !== this._latchedCallerId;
            const deadBoundCaller = this._latchedCallerId !== null &&
                !this._isCallerAlive(this._latchedCallerId);
            if (callerChanged &&
                (!deadBoundCaller || this._pausePathBlocksInput()))
                return {ok: false, status: 'caller_mismatch'};
            if (runtimeSessionMarker !== this._latchedRuntimeSessionMarker)
                return {ok: false, status: 'takeover_latched'};
            if (this._pausePathBlocksInput())
                return {ok: false, status: 'pause_present'};
            let authorized = false;
            try {
                authorized = this._takeResumeAuthorization(
                    this._pauseId, this._sessionMarker) === true;
            } catch (_) {
                authorized = false;
            }
            if (!authorized)
                return {ok: false, status: 'resume_not_authorized'};
            this._clearAuthorizedTakeover();
        } else if (this._pausePathBlocksInput()) {
            return {ok: false, status: 'pause_present'};
        }

        this._activeLeaseId = leaseId;
        this._activeCallerId = callerId;
        this._activePurposeCode = purposeCode;
        this._runtimeSessionMarker = runtimeSessionMarker;
        return {ok: true, status: 'started'};
    }

    endInputLease(leaseId, callerId) {
        if (!this._activeLeaseId || this._activeLeaseId !== leaseId ||
            callerId !== this._activeCallerId)
            return {ok: false, status: 'lease_mismatch'};
        this._activeLeaseId = null;
        this._activeCallerId = null;
        this._activePurposeCode = null;
        this._runtimeSessionMarker = null;
        this._expectation = null;
        this._syntheticScroll = null;
        this._focusExpectation = null;
        return {ok: true, status: 'ended'};
    }

    mutationEligibility(callerId, allowedPurposeCodes = null) {
        this._reconcileOrphanedTakeover();
        if (this._takeoverLatched)
            return {allowed: false, status: 'takeover_latched'};
        if (!this._activeLeaseId)
            return {allowed: false, status: 'lease_required'};
        if (callerId !== this._activeCallerId)
            return {allowed: false, status: 'caller_mismatch'};
        if (this._pausePathBlocksInput())
            return {allowed: false, status: 'pause_present'};
        if (Array.isArray(allowedPurposeCodes) &&
            !allowedPurposeCodes.includes(this._activePurposeCode))
            return {allowed: false, status: 'purpose_mismatch'};
        return {allowed: true, status: 'allowed'};
    }

    arm(actionId, leaseId, sequence, nowMs, callerId) {
        if (!validIdentifier(actionId) || !validIdentifier(leaseId))
            throw new Error('action and lease identifiers are invalid');
        if (leaseId !== this._activeLeaseId ||
            !this.mutationEligibility(callerId).allowed)
            throw new Error('input lease is not eligible for pointer arming');
        this._clearExpiredSyntheticScroll(nowMs);
        if (this._expectation?.status === 'armed' || this._syntheticScroll)
            throw new Error('an expected pointer sequence is already armed');

        const normalized = validateExpectedSequence(sequence);
        this._expectation = {
            actionId,
            leaseId,
            events: normalized.events,
            eventCount: normalized.events.length,
            nextIndex: 0,
            armedAtMs: Number(nowMs),
            deadlineMs: Number(nowMs) + EXPECTED_SEQUENCE_TIMEOUT_MS,
            status: 'armed',
        };
    }

    cancel(actionId, leaseId, callerId) {
        if (callerId !== this._activeCallerId || !this._expectation ||
            this._expectation.actionId !== actionId ||
            this._expectation.leaseId !== leaseId)
            return false;

        this._expectation = null;
        if (!this._syntheticScroll?.confirmed)
            this._syntheticScroll = null;
        return true;
    }

    authorizeSyntheticScroll(
        actionId, leaseId, eventIndex, sourceDevice, nowMs, callerId) {
        this._clearExpiredSyntheticScroll(nowMs);
        if (!validIdentifier(actionId) || !validIdentifier(leaseId) ||
            !Number.isSafeInteger(eventIndex) || eventIndex < 0 ||
            !SYNTHETIC_SCROLL_SOURCE_DEVICES.has(sourceDevice) ||
            !this.mutationEligibility(callerId, ['pointer_scroll']).allowed ||
            !this._isCallerAlive(callerId) || this._syntheticScroll)
            return {ok: false, status: 'rejected', authorizationId: ''};
        const expectation = this._expectation;
        const expectedEvent = expectation?.status === 'armed'
            ? expectation.events?.[expectation.nextIndex]
            : null;
        if (!expectation || expectation.actionId !== actionId ||
            expectation.leaseId !== leaseId ||
            expectation.nextIndex !== eventIndex ||
            expectedEvent?.class !== 'scroll' ||
            Number(nowMs) > expectation.deadlineMs)
            return {ok: false, status: 'sequence_mismatch', authorizationId: ''};

        let authorizationId;
        try {
            authorizationId = this._authorizationIdFactory();
        } catch (_) {
            return {ok: false, status: 'authorization_unavailable', authorizationId: ''};
        }
        if (!validIdentifier(authorizationId))
            return {ok: false, status: 'authorization_invalid', authorizationId: ''};
        this._syntheticScroll = {
            authorizationId,
            actionId,
            leaseId,
            callerId,
            eventIndex,
            sourceDevice,
            expectedEvent: {...expectedEvent},
            authorizedAtMs: Number(nowMs),
            deadlineMs: expectation.deadlineMs,
            confirmed: false,
            advanced: false,
            advancedBy: null,
            echoObserved: false,
            echoCount: 0,
        };
        return {ok: true, status: 'authorized', authorizationId};
    }

    confirmSyntheticScroll(
        authorizationId, actionId, leaseId, eventIndex, nowMs, callerId) {
        this._clearExpiredSyntheticScroll(nowMs);
        const synthetic = this._syntheticScroll;
        if (!synthetic || synthetic.confirmed ||
            synthetic.authorizationId !== authorizationId ||
            synthetic.actionId !== actionId ||
            synthetic.leaseId !== leaseId ||
            synthetic.eventIndex !== eventIndex ||
            synthetic.callerId !== callerId ||
            !this.mutationEligibility(callerId, ['pointer_scroll']).allowed ||
            !this._isCallerAlive(callerId) ||
            Number(nowMs) > synthetic.deadlineMs)
            return {ok: false, status: 'rejected'};

        const expectation = this._expectation;
        const capturedFirst = synthetic.advanced &&
            synthetic.advancedBy === 'captured' &&
            (expectation?.nextIndex === eventIndex + 1 ||
                expectation?.status === 'completed');
        if (!capturedFirst) {
            const expectedEvent = expectation?.status === 'armed'
                ? expectation.events?.[expectation.nextIndex]
                : null;
            if (!expectation || expectation.actionId !== actionId ||
                expectation.leaseId !== leaseId ||
                expectation.nextIndex !== eventIndex ||
                !expectedEvent ||
                !eventsMatch(expectedEvent, synthetic.expectedEvent)) {
                this._markUnexpected('synthetic_confirmation_mismatch');
                return {ok: false, status: 'sequence_mismatch'};
            }
            this._advanceExpectedPointer(nowMs);
            synthetic.advanced = true;
            synthetic.advancedBy = 'confirmed';
        }
        synthetic.confirmed = true;
        return {ok: true, status: capturedFirst
            ? 'confirmed_after_capture'
            : 'confirmed'};
    }

    tick(nowMs) {
        this._clearExpiredSyntheticScroll(nowMs);
        if (this._activeLeaseId &&
            this._expectation?.status === 'armed' &&
            Number(nowMs) > this._expectation.deadlineMs)
            this._markUnexpected('expectation_timeout');
        if (this._activeLeaseId && this._focusExpectation &&
            Number(nowMs) > this._focusExpectation.deadlineMs)
            this._markUnexpected('expected_focus_timeout');
    }

    observePointer(event, nowMs, trustedSource = false) {
        const observed = normalizedObservedEvent(event);
        if (observed)
            this._pointer = {x: observed.x, y: observed.y};

        if (!this._activeLeaseId)
            return true;

        // AppShots are explicitly started from the composer and never emit
        // pointer input. The click/release that selected the attachment may
        // still be delivered after the short-lived capture lease begins; it
        // must not be mistaken for an agent-versus-human takeover.
        if (this._activePurposeCode === 'appshot_capture')
            return true;

        this._clearExpiredSyntheticScroll(nowMs);
        const synthetic = this._syntheticScroll;
        if (synthetic && observed &&
            event?.source_device === synthetic.sourceDevice &&
            eventsMatch(synthetic.expectedEvent, observed)) {
            synthetic.echoObserved = true;
            synthetic.echoCount += 1;
            if (!synthetic.advanced && this._expectation?.status === 'armed' &&
                this._expectation.nextIndex === synthetic.eventIndex) {
                this._advanceExpectedPointer(nowMs);
                synthetic.advanced = true;
                synthetic.advancedBy = 'captured';
            }
            return true;
        }

        if (!this._expectation) {
            this._markUnexpected(observed
                ? 'pointer_without_expectation'
                : 'unknown_pointer_event');
            return false;
        }

        if (this._expectation.status === 'completed') {
            this._markUnexpected('pointer_sequence_extra');
            return false;
        }

        if (Number(nowMs) > this._expectation.deadlineMs) {
            this._markUnexpected('pointer_late');
            return false;
        }

        if (!trustedSource &&
            event?.source_device !== EXPECTED_POINTER_DEVICE) {
            this._markUnexpected('source_mismatch');
            return false;
        }

        if (!observed) {
            this._markUnexpected('unknown_pointer_event');
            return false;
        }

        const expected = this._expectation.events[this._expectation.nextIndex];
        if (!expected || !eventsMatch(expected, observed)) {
            this._markUnexpected('pointer_sequence_mismatch');
            return false;
        }

        this._advanceExpectedPointer(nowMs);
        return true;
    }

    _advanceExpectedPointer(nowMs) {
        this._expectation.nextIndex += 1;
        if (this._expectation.nextIndex === this._expectation.eventCount) {
            this._expectation.status = 'completed';
            this._expectation.events = null;
            return;
        }
        this._expectation.deadlineMs = Number(nowMs) +
            EXPECTED_SEQUENCE_TIMEOUT_MS;
    }

    observePointerPosition(x, y) {
        const next = {
            x: normalizeCoordinate(x),
            y: normalizeCoordinate(y),
        };
        if (this._pointer.x === next.x && this._pointer.y === next.y)
            return false;
        this._pointer = next;
        if (this._activeLeaseId &&
            this._activePurposeCode !== 'appshot_capture') {
            const expected = this._expectation?.status === 'armed'
                ? this._expectation.events?.[this._expectation.nextIndex]
                : null;
            const expectedMotion = expected?.class === 'motion' &&
                expected.x === next.x && expected.y === next.y;
            if (!expectedMotion)
                this._markUnexpected('pointer_position_changed');
        }
        return true;
    }

    observeFocus(focus, nowMs = 0) {
        const normalized = normalizeFocus(focus);
        if (sameFocus(this._focus, normalized))
            return false;

        this._focus = normalized;
        if (!this._activeLeaseId)
            return true;
        if (this._focusExpectation) {
            const expected = this._focusExpectation;
            if (Number(nowMs) <= expected.deadlineMs) {
                if (sameFocus(normalized, expected.focus)) {
                    this._focusExpectation = null;
                    return true;
                }
                // GNOME can briefly report no focused window while raising a
                // window. Keep waiting for the exact authorized window and PID.
                // Unexpected pointer input still latches independently.
                if (normalized.window_id === null && normalized.pid === null)
                    return true;
            }
            this._focusExpectation = null;
        }
        this._markUnexpected('focus_changed');
        return true;
    }

    initializeFocus(focus) {
        this._focus = normalizeFocus(focus);
    }

    // Refresh the baseline only while no input lease is active. A delayed
    // duplicate focus signal after acquisition then cannot look like takeover;
    // a real change during the lease is still observed and latched.
    sampleFocusBeforeLease(focus) {
        if (this._activeLeaseId)
            return false;
        this.initializeFocus(focus);
        return true;
    }

    armExpectedFocus(callerId, focus, nowMs) {
        if (!this.mutationEligibility(callerId).allowed ||
            this._focusExpectation)
            return false;
        const normalized = normalizeFocus(focus);
        if (normalized.window_id === null)
            return false;
        if (sameFocus(this._focus, normalized))
            return true;
        this._focusExpectation = {
            focus: normalized,
            deadlineMs: Number(nowMs) + EXPECTED_SEQUENCE_TIMEOUT_MS,
        };
        return true;
    }

    cancelExpectedFocus(callerId) {
        if (callerId !== this._activeCallerId || !this._focusExpectation)
            return false;
        this._focusExpectation = null;
        return true;
    }

    authorizePauseCaller(
        pauseId, runtimeSessionMarker, callerId, purposeCode = null) {
        this._reconcileOrphanedTakeover();
        if (!this._takeoverLatched || pauseId !== this._pauseId ||
            runtimeSessionMarker !== this._latchedRuntimeSessionMarker ||
            (purposeCode !== null && purposeCode !== this._latchedPurposeCode))
            return false;
        if (callerId === this._latchedCallerId)
            return true;
        if (this._latchedCallerId === null && this._hydratedUnboundPause)
            return true;
        return !this._isCallerAlive(this._latchedCallerId);
    }

    // Re-showing a notification does not consume a decision or transfer the
    // input lease. Allow it for the same exact persisted pause even when a
    // different live backend owns the eventual decision.
    authorizePauseNotification(pauseId, runtimeSessionMarker, purposeCode) {
        return this._takeoverLatched && pauseId === this._pauseId &&
            runtimeSessionMarker === this._latchedRuntimeSessionMarker &&
            purposeCode === this._latchedPurposeCode;
    }

    claimPauseCaller(pauseId, runtimeSessionMarker, callerId) {
        if (!this.authorizePauseCaller(
            pauseId, runtimeSessionMarker, callerId))
            return false;
        this._latchedCallerId = callerId;
        this._hydratedUnboundPause = false;
        return true;
    }

    claimHydratedPausePresenter(
        pauseId, runtimeSessionMarker, callerId, purposeCode) {
        if (!this._hydratedUnboundPause || this._latchedCallerId !== null ||
            !this.authorizePauseCaller(
                pauseId, runtimeSessionMarker, callerId, purposeCode))
            return false;
        this._latchedCallerId = callerId;
        this._hydratedUnboundPause = false;
        return true;
    }

    publicState(nowMs) {
        this.tick(nowMs);
        this._reconcileOrphanedTakeover();
        const expectation = this._expectation
            ? {
                action_id: this._expectation.actionId,
                lease_id: this._expectation.leaseId,
                status: this._expectation.status,
                next_index: this._expectation.nextIndex,
                event_count: this._expectation.eventCount,
                armed_at_ms: this._expectation.armedAtMs,
                deadline_ms: this._expectation.deadlineMs,
            }
            : null;
        const focusExpectation = this._focusExpectation
            ? {
                window_id: this._focusExpectation.focus.window_id,
                pid: this._focusExpectation.focus.pid,
                deadline_ms: this._focusExpectation.deadlineMs,
            }
            : null;
        const syntheticScroll = this._syntheticScroll
            ? {
                action_id: this._syntheticScroll.actionId,
                lease_id: this._syntheticScroll.leaseId,
                event_index: this._syntheticScroll.eventIndex,
                source_device: this._syntheticScroll.sourceDevice,
                authorized_at_ms: this._syntheticScroll.authorizedAtMs,
                deadline_ms: this._syntheticScroll.deadlineMs,
                confirmed: this._syntheticScroll.confirmed,
                advanced: this._syntheticScroll.advanced,
                advanced_by: this._syntheticScroll.advancedBy,
                echo_observed: this._syntheticScroll.echoObserved,
                echo_count: this._syntheticScroll.echoCount,
            }
            : null;

        return {
            extension_contract_version: EXTENSION_CONTRACT_VERSION,
            session_marker: this._sessionMarker,
            input_monitor_scope: INPUT_MONITOR_SCOPE,
            unexpected_generation: this._unexpectedGeneration,
            pointer: {...this._pointer},
            focus: {...this._focus},
            expectation,
            synthetic_scroll: syntheticScroll,
            focus_expectation: focusExpectation,
            last_reason: this._lastReason,
            active_lease_id: this._activeLeaseId,
            active_purpose_code: this._activePurposeCode,
            takeover_latched: this._takeoverLatched,
            pause_id: this._pauseId,
            pause_persisted: this._pausePersisted,
            notification_delivery: this._notificationDelivery,
            caller_authority_bound: Boolean(this._activeCallerId) ||
                (this._latchedCallerId !== null &&
                    this._isCallerAlive(this._latchedCallerId)),
        };
    }

    recordNotificationDelivery(pauseId, delivered) {
        if (!this._takeoverLatched || pauseId !== this._pauseId)
            return false;
        this._notificationDelivery = delivered === true
            ? 'delivered'
            : 'failed';
        return true;
    }

    _markUnexpected(reason) {
        this._unexpectedGeneration += 1;
        this._expectation = null;
        this._syntheticScroll = null;
        this._focusExpectation = null;
        this._lastReason = reason;
        if (!this._activeLeaseId || this._takeoverLatched)
            return;

        // A screenshot lease is a user-requested capture transaction, not an
        // autonomous input session. Unexpected focus cancels it immediately,
        // but must not persist a global pause or summon the native Resume UI.
        if (this._activePurposeCode === 'appshot_capture') {
            this._activeLeaseId = null;
            this._activeCallerId = null;
            this._activePurposeCode = null;
            this._runtimeSessionMarker = null;
            return;
        }

        this._takeoverLatched = true;
        this._latchedPurposeCode = this._activePurposeCode;
        this._latchedRuntimeSessionMarker = this._runtimeSessionMarker;
        this._latchedCallerId = this._activeCallerId;
        this._hydratedUnboundPause = false;
        // The latch, not the old lease, becomes authoritative immediately.
        // This prevents further mutations and lets one later native-authorized
        // Begin establish a genuinely fresh lease after disk pause clearance.
        this._activeLeaseId = null;
        this._activeCallerId = null;
        this._activePurposeCode = null;
        this._runtimeSessionMarker = null;
        try {
            const pauseId = this._pauseIdFactory();
            if (!validIdentifier(pauseId))
                throw new Error('pause identifier is invalid');
            this._pauseId = pauseId;
        } catch (_) {
            this._pauseId = null;
        }

        if (!this._pauseId) {
            this._pausePersisted = false;
            this._notificationDelivery = 'failed';
            return;
        }

        const payload = {
            schema_version: 1,
            pause_id: this._pauseId,
            reason: 'human_input_detected',
            purpose: this._latchedPurposeCode,
            created_at_wall_ms: this._safeWallClockMs(),
            session_marker: this._latchedRuntimeSessionMarker,
            source_generation: this._unexpectedGeneration,
        };
        try {
            const persistence = this._persistPause(payload);
            this._pausePersisted = persistence === true ||
                persistence?.persisted === true;
        } catch (_) {
            this._pausePersisted = false;
        }

        try {
            this._notificationDelivery = this._presentNotification(
                this._pauseId, this._latchedPurposeCode) === true
                ? 'delivered'
                : 'failed';
        } catch (_) {
            this._notificationDelivery = 'failed';
        }
    }

    _pausePathBlocksInput() {
        try {
            return this._pauseFilePresent() !== false;
        } catch (_) {
            return true;
        }
    }

    _clearExpiredSyntheticScroll(nowMs) {
        if (this._syntheticScroll &&
            Number(nowMs) > this._syntheticScroll.deadlineMs)
            this._syntheticScroll = null;
    }

    _safeWallClockMs() {
        const value = Number(this._wallClockMs());
        return Number.isSafeInteger(value) && value >= 0 ? value : 0;
    }

    _isCallerAlive(callerId) {
        try {
            return this._callerIsAlive(callerId) !== false;
        } catch (_) {
            return true;
        }
    }

    _clearAuthorizedTakeover() {
        this._takeoverLatched = false;
        this._pauseId = null;
        this._pausePersisted = false;
        this._notificationDelivery = 'not_attempted';
        this._latchedPurposeCode = null;
        this._latchedRuntimeSessionMarker = null;
        this._latchedCallerId = null;
        this._hydratedUnboundPause = false;
        this._lastReason = null;
    }

    // The takeover latch is the in-memory stand-in for a persisted pause
    // record. It is released by a lease acquired from the same app instance
    // that created the pause, so an app that restarts or crashes after the
    // human-control decision was consumed leaves the latch behind with no
    // remaining path to release it. The cleared tombstone names the exact
    // pause that was retired, so it is the only evidence that the latch may
    // go: the tombstone must name the latched pause and no pause may still
    // be pending on disk. Anything else keeps the latch in place.
    _reconcileOrphanedTakeover() {
        if (!this._takeoverLatched || !this._pauseId)
            return false;
        let cleared = null;
        try {
            cleared = this._clearedPauseRecord();
        } catch (_) {
            return false;
        }
        if (!cleared || typeof cleared !== 'object' ||
            Array.isArray(cleared) ||
            cleared.pause_id !== this._pauseId)
            return false;
        if (this._pausePathBlocksInput())
            return false;
        this._releaseOrphanedTakeover();
        return true;
    }

    _releaseOrphanedTakeover() {
        this._clearAuthorizedTakeover();
        this._lastReason = 'orphaned_takeover_released';
    }
}

export class DecisionPolicy {
    constructor(sessionMarker, tokenFactory) {
        if (!validIdentifier(sessionMarker))
            throw new Error('session marker is invalid');
        if (typeof tokenFactory !== 'function')
            throw new Error('token factory is required');

        this._sessionMarker = sessionMarker;
        this._tokenFactory = tokenFactory;
        this._everPresented = new Set();
        this._activeNotifications = new Set();
        this._pending = new Map();
        this._consumedResumeAuthorizations = new Set();
    }

    present(pauseId, purposeCode) {
        if (!validIdentifier(pauseId))
            throw new Error('pause identifier is invalid');
        if (!Object.hasOwn(PURPOSE_LABELS, purposeCode))
            throw new Error('purpose code is unsupported');

        const key = this._key(pauseId);
        const allowSound = !this._everPresented.has(key);
        if (this._activeNotifications.has(key) ||
            this._pending.get(pauseId)?.decision === 'resume') {
            return {
                created: false,
                allow_sound: false,
                purpose_label: PURPOSE_LABELS[purposeCode],
            };
        }

        this._everPresented.add(key);
        this._activeNotifications.add(key);
        return {
            created: true,
            allow_sound: allowSound,
            purpose_label: PURPOSE_LABELS[purposeCode],
        };
    }

    recordResume(pauseId) {
        if (!this._activeNotifications.has(this._key(pauseId)))
            return false;
        return this.recordNativeResume(pauseId);
    }

    // The Shell shortcut checks the active persisted pause before calling
    // this. It does not need a live MessageTray notification.
    recordNativeResume(pauseId) {
        if (!validIdentifier(pauseId))
            return false;
        const key = this._key(pauseId);
        if (this._pending.get(pauseId)?.decision === 'resume' ||
            this._consumedResumeAuthorizations.has(key))
            return false;
        // Keep control intentionally leaves the resident native surface open.
        // Let a later native Resume click supersede that pending choice without
        // requiring the agent to consume Keep before the user can change it.
        this._pending.set(pauseId, {
            decision: 'resume',
            resume_token: this._tokenFactory(),
        });
        this._activeNotifications.delete(key);
        return true;
    }

    recordKeepControl(pauseId) {
        if (!this._activeNotifications.has(this._key(pauseId)) ||
            this._pending.has(pauseId))
            return false;
        this._pending.set(pauseId, {
            decision: 'keep_control',
            resume_token: null,
        });
        return true;
    }

    recordDismissed(pauseId) {
        // Dismissal, expiry, or source teardown is intentionally not a decision.
        this._activeNotifications.delete(this._key(pauseId));
    }

    consume(pauseId, sessionMarker) {
        const empty = {
            session_marker: this._sessionMarker,
            pause_id: pauseId,
            decision: null,
            resume_token: null,
        };
        if (sessionMarker !== this._sessionMarker)
            return empty;

        const decision = this._pending.get(pauseId);
        if (!decision)
            return empty;

        this._pending.delete(pauseId);
        if (decision.decision === 'resume')
            this._consumedResumeAuthorizations.add(this._key(pauseId));
        return {...empty, ...decision};
    }

    takeConsumedResumeAuthorization(pauseId, sessionMarker) {
        if (sessionMarker !== this._sessionMarker)
            return false;
        const key = this._key(pauseId);
        if (!this._consumedResumeAuthorizations.has(key))
            return false;
        this._consumedResumeAuthorizations.delete(key);
        return true;
    }

    _key(pauseId) {
        return `${this._sessionMarker}:${pauseId}`;
    }
}
