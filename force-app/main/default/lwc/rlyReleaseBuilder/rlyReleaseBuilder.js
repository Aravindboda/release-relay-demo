import APP_NAME from '@salesforce/label/c.RLY_App_Name';
import { LightningElement, api, wire } from 'lwc';
import { HubGate } from 'c/rlyHubGate';
import { CurrentPageReference, NavigationMixin } from 'lightning/navigation';
import getStart from '@salesforce/apex/RlyChangesController.getStart';
import { highlightParts, searchTerm } from 'c/rlyListSearch';
import describeTypes from '@salesforce/apex/RlyChangesController.describeTypes';
import listChanges from '@salesforce/apex/RlyChangesController.listChanges';
import detectTests from '@salesforce/apex/RlyChangesController.detectTests';
import inactiveTriggers from '@salesforce/apex/RlyChangesController.inactiveTriggers';
import raiseRelease from '@salesforce/apex/RlyReleasesController.raiseRelease';
import flowVersions from '@salesforce/apex/RlyChangesController.flowVersions';
import listTrackedPage from '@salesforce/apex/RlyChangePartsController.listTrackedPage';
import listFolderPage from '@salesforce/apex/RlyChangePartsController.listFolderPage';
import listFieldPage from '@salesforce/apex/RlyChangePartsController.listFieldPage';
import {
    PARALLEL, TEST_NAMES_PER_CALL, FLOW_NAMES_PER_CALL, KIND_FOLDER, KIND_FIELDS,
    listingParts, afterFailure, mergeChanges
} from './changeParts';
import { parseManifest, manifestSummary, typesToList, matchManifest, textKey, MANIFEST_MAX } from './manifest';
import getAppend from '@salesforce/apex/RlyAppendController.getAppend';
import appendChanges from '@salesforce/apex/RlyAppendController.appendChanges';
import { errorText, clearSearchBox, runPool } from 'c/rlyShared';


const PAGE = 200;
/** Build 67: how changes are picked on step 1, remembered in this browser. */
const PICK_KEY = 'rr-newrelease-pick';
const PICK_CHANGED = 'changed';
const PICK_XML = 'xml';

function readPick() {
    try {
        return window.localStorage.getItem(PICK_KEY) === PICK_XML ? PICK_XML : PICK_CHANGED;
    } catch {
        return PICK_CHANGED;
    }
}

function savePick(value) {
    try {
        window.localStorage.setItem(PICK_KEY, value);
    } catch {
        // the choice just isn't remembered (private window, blocked storage)
    }
}
/** The release page's tab (Releases), where Cancel in append mode goes back to. */
const RELEASES_TAB = 'RLY_My_Releases';
const WINDOWS = [
    { label: 'Last 7 days', value: '7' },
    { label: 'Last 30 days', value: '30' },
    { label: 'Any time', value: 'any' },
    { label: 'Since a date…', value: 'date' }
];
const SHOW = [
    { label: 'Custom + standard', value: 'both' },
    { label: 'Custom', value: 'custom' },
    { label: 'Standard', value: 'standard' }
];
const TYPE_GROUPS = [
    ['Code', ['ApexClass', 'ApexTrigger', 'ApexPage', 'ApexComponent', 'LightningComponentBundle', 'AuraDefinitionBundle', 'StaticResource']],
    ['Automation', ['Flow', 'FlowDefinition', 'WorkflowRule', 'ApprovalProcess', 'AssignmentRules', 'AutoResponseRules', 'EscalationRules']],
    ['Data model', ['CustomObject', 'CustomField', 'StandardValueSet', 'GlobalValueSet', 'RecordType', 'ValidationRule', 'BusinessProcess', 'CustomMetadata']],
    ['Access and UI', ['Layout', 'FlexiPage', 'PermissionSet', 'PermissionSetGroup', 'Profile', 'CustomTab', 'CustomApplication', 'ListView', 'QuickAction', 'CompactLayout']]
];

/** RaiseRequest.flowChoices[].choice: what happens to a flow after it's deployed into each org. */
const FLOW_KEEP = 'Keep';
const FLOW_ACTIVATE = 'Activate';
const FLOW_INACTIVE = 'Inactive';
const FLOW_STATUS_CLS = { Active: 'rr-pill rr-pill-info', Draft: 'rr-pill rr-pill-wait', InvalidDraft: 'rr-pill rr-pill-bad', Obsolete: 'rr-pill rr-pill-none' };
const FLOW_STATUS_LABEL = { Active: 'Active', Draft: 'Draft', InvalidDraft: 'Invalid draft', Obsolete: 'Obsolete' };
/**
 * Approval preview on Review (board HubApprovalFlowsEvidence 2). The hub decides with RlyApprovalRules when the checks
 * pass; this mirrors its buckets only to tell the user early. Anything not listed is "Other".
 */
const TYPE_BUCKETS = {
    ApexClass: 'Apex', ApexTrigger: 'Apex', Flow: 'Flows', FlowDefinition: 'Flows',
    Profile: 'Profiles_Permissions', PermissionSet: 'Profiles_Permissions', PermissionSetGroup: 'Profiles_Permissions',
    CustomPermission: 'Profiles_Permissions', MutingPermissionSet: 'Profiles_Permissions',
    CustomObject: 'Objects_Fields', CustomField: 'Objects_Fields', RecordType: 'Objects_Fields', ValidationRule: 'Objects_Fields'
};
const BUCKET_WORDS = {
    Apex: 'an Apex class', Flows: 'a Flow', Profiles_Permissions: 'a Profile or permission set', Objects_Fields: 'an object or field',
    Deletions: 'deletions', Manual_Steps: 'manual steps', Hotfix: 'a hotfix', Other: 'other changes'
};

function chunks(list, size) {
    const out = [];
    for (let i = 0; i < list.length; i += size) {
        out.push(list.slice(i, i + size));
    }
    return out;
}

function groupOf(type) {
    const g = TYPE_GROUPS.find(([, types]) => types.includes(type));
    return g ? g[0] : 'Other';
}

function words(type) {
    return type.replace(/([a-z])([A-Z])/g, '$1 $2');
}

/** A deletion's selection key: never the same as the key of the component it removes, so both can't be one row. */
function deletionKey(type, name) {
    return 'del|' + type + ':' + name;
}

/** Deletions from the org get their own keys and are never ticked for the user. */
/** The picks the Sync status tab left for New Release (read once, then removed). */
function readSyncPick() {
    try {
        const raw = window.sessionStorage.getItem('rlySyncPick');
        window.sessionStorage.removeItem('rlySyncPick');
        const pick = raw ? JSON.parse(raw) : null;
        return pick && pick.orgId ? pick : undefined;
    } catch {
        return undefined;
    }
}

function asDeletion(c) {
    return { ...c, key: deletionKey(c.type, c.name), deleted: true };
}

function marked(c) {
    return c.deleted ? asDeletion(c) : c;
}

// Orgs listed at once on step 2; search narrows the rest.
const ORG_LIMIT = 50;
// Salesforce's sandbox types, smallest first. Production is the hub, where releases end, so it isn't a source.
const ENVIRONMENTS = [
    { value: 'Developer', label: 'Developer sandbox or Developer Edition', hint: 'Metadata only' },
    { value: 'Developer_Pro', label: 'Developer Pro sandbox', hint: 'Metadata, more storage · refresh every day' },
    { value: 'Partial_Copy', label: 'Partial Copy sandbox', hint: 'Metadata and sample data · refresh every 5 days' },
    { value: 'Full_Copy', label: 'Full Copy sandbox', hint: 'Copy of production · refresh every 29 days' }
];

export default class RlyReleaseBuilder extends NavigationMixin(HubGate(LightningElement)) {
    // ---------- append mode: add changes to an open release (RlyAppendController) ----------

    _appendTo;
    /** RlyAppendService.AppendStart: the release, its developer org, target and what's in it already. */
    appendInfo;
    appendError;

    /**
     * Append mode: the release to add changes to. Set by the page state c__appendTo (the release page's "Add changes
     * from <org>") or by a parent. Steps 1 and 2 are skipped: it starts at Select for the release's org and target.
     */
    @api
    get appendTo() {
        return this._appendTo;
    }
    set appendTo(value) {
        this.useAppend(value);
    }

    // The release to add changes to, from a parent (appendTo) or the page state; loads it when it changed.
    useAppend(value) {
        const changed = value !== this._appendTo;
        this._appendTo = value;
        if (changed && value && this.start) {
            this.loadAppend();
        }
    }

    /** Append mode came from the page state (so opening New Release again without it starts a normal release). */
    appendFromState = false;
    /** The release changes were just added to: its page state doesn't open append mode again (build 52). */
    appendDoneFor;

    /** Picks handed over by the Sync status tab (sessionStorage rlySyncPick, page state c__syncPick). */
    pendingPick;

    @wire(CurrentPageReference)
    readPageState(ref) {
        if (ref && ref.state && ref.state.c__syncPick && !this.pendingPick) {
            this.pendingPick = readSyncPick();
            if (this.pendingPick && this.start) {
                this.applyPickStart();
            }
        }
        const id = ref && ref.state ? ref.state.c__appendTo : undefined;
        if (id && id !== this._appendTo && id !== this.appendDoneFor) {
            this.appendFromState = true;
            this.useAppend(id);
        } else if (!id && ref && this.appendFromState) {
            this.leaveAppend();
        }
    }

    /** Back to a normal New Release. */
    leaveAppend() {
        this.appendFromState = false;
        this._appendTo = undefined;
        this.appendInfo = undefined;
        this.appendError = undefined;
        this.selected = new Set();
        this.raisedId = undefined;
        this.step = 'origin';
    }

    get isAppend() { return !!this.appendInfo; }
    get appendName() { return this.appendInfo ? this.appendInfo.name : ''; }
    /** Selection keys of what the release has already: they show ticked and locked. */
    get lockedKeys() {
        const out = new Set();
        ((this.appendInfo && this.appendInfo.components) || []).forEach((c) => {
            out.add(c.deleted ? deletionKey(c.type, c.name) : c.type + ':' + c.name);
        });
        return out;
    }
    get appendTests() { return (this.appendInfo && this.appendInfo.tests) || []; }
    get appendTitle() { return 'Add changes to ' + this.appendName; }
    get inReleaseText() { return 'In ' + this.appendName; }

    /** Reads the release, then opens Select for its developer org. */
    async loadAppend() {
        this.appendError = undefined;
        try {
            const info = await getAppend({ releaseId: this._appendTo });
            this.appendInfo = info;
            this.orgId = info.sourceOrgId;
            this.selected = new Set();
            this.manualOnly = false;
            this.raisedId = undefined;
            if (this.windowChoice === 'date') {
                this.windowChoice = '7';
            }
            this.search = '';
            this.step = 'select';
            this.scan(false);
        } catch (e) {
            this.appendInfo = undefined;
            this.appendError = errorText(e);
        }
    }

    /** Append mode: the window buttons on Select (Since a date isn't offered there). */
    get appendWindows() {
        return this.windowButtons.filter((w) => w.value !== 'date');
    }
    handleAppendWindow(event) {
        this.windowChoice = event.currentTarget.dataset.value;
        this.scan(false);
    }

    /** Back to the release's page (Cancel in append mode). */
    backToRelease() {
        this[NavigationMixin.Navigate]({
            type: 'standard__navItemPage',
            attributes: { apiName: RELEASES_TAB },
            state: { c__release: this._appendTo }
        });
    }

    get appendSummary() {
        const n = this.addedItems.length;
        const d = this.deletionItems.length;
        const parts = [];
        if (n) {
            parts.push(n + (n === 1 ? ' component' : ' components'));
        }
        if (d) {
            parts.push(d + (d === 1 ? ' deletion' : ' deletions'));
        }
        return 'Adds ' + (parts.join(' and ') || 'nothing') + ' to ' + this.appendName;
    }
    get appendLabel() { return this.raising ? 'Adding…' : 'Add to ' + this.appendName; }

    /**
     * RlyHubGuard.getHubStatus: the org's mode (hub, setup, sandbox, copy). In a sandbox, a sandbox copy of the hub or a
     * production org not set up yet this tab shows only rlyOrgGate, and nothing else is loaded.
     */
    hubStatus;
    /** The status has been read, or failed to read (then the tab works as on the hub: the server refuses actions anyway). */
    statusRead = false;

    /** The app's name, from Custom Label RLY_App_Name, so each owner can rename it. */
    get appName() { return APP_NAME; }
    windows = WINDOWS;
    showOptions = SHOW;

    step = 'origin';
    envChoice;
    orgSearch = '';
    loading = false;
    start;
    error;

    // source
    orgId;
    windowChoice = '7';
    sinceDate;
    changedBy = 'me';

    // scan
    scanning = false;
    scanDone = 0;
    scanTotal = 0;
    scanErrors = [];
    /** Listing parts that still failed after their retries: { key, label, reason, part }, each with Try again. */
    scanFailures = [];
    retrying = false;
    cache = {};
    changes = [];
    tests = new Set();
    /** Apex triggers switched off (Status Inactive) in the source org: they deploy inactive and need no test class. */
    inactive = new Set();

    // select
    typeFilter = 'all';
    show = 'both';
    search = '';
    shown = PAGE;
    selected = new Set();
    drawerOpen = false;
    allTypes = [];

    // what the last deletions picked (Delete from the branch, Sync status) say
    deletionResult;
    deletionResultBad = false;

    connectedCallback() {
        this.pickMode = readPick();
        this.readHubStatus();
    }

    renderedCallback() {
        // build 67: the xml box is drawn again when step 1 shows; it gets the xml back (value={} isn't kept by LWC)
        const area = this.template.querySelector('[data-xml-area]');
        if (area && area.value !== this.manifestText) {
            area.value = this.manifestText;
        }
    }

    // ---------- build 67: pick changes from a package.xml ----------

    pickMode = PICK_CHANGED;
    manifestText = '';
    manifestFileError;
    /** What the xml found in the source org: { found: number, missing: [] }. */
    manifestMatch;

    /** Not in Add to a release (it starts at Select with the release's own components). */
    get canPickXml() { return !this.isAppend; }
    get pickXml() { return this.canPickXml && this.pickMode === PICK_XML; }
    get pickCards() {
        return [
            { value: PICK_CHANGED, icon: 'utility:clock', label: 'Changed in ' + (this.sourceName || 'the org'), hint: 'What changed in a time window, by you or anyone' },
            { value: PICK_XML, icon: 'utility:file', label: 'From package.xml', hint: 'Exactly the components a package.xml lists' }
        ].map((c) => {
            const on = (c.value === PICK_XML) === this.pickXml;
            return { ...c, checked: on ? 'true' : 'false', cls: 'rr-pick-card' + (on ? ' rr-pick-on' : '') };
        });
    }
    handlePick(event) {
        this.pickMode = event.currentTarget.dataset.value;
        savePick(this.pickMode);
    }
    get manifest() { return parseManifest(this.manifestText); }
    get manifestReady() { return !this.manifestFileError && !this.manifest.error && this.manifest.entries > 0; }
    get manifestLine() {
        if (this.manifestFileError) {
            return this.manifestFileError;
        }
        const m = this.manifest;
        if (m.empty) {
            return 'The xml says which components; they still come from ' + (this.sourceName || 'the org') + ' when you raise. * takes every one of a type.';
        }
        return m.error || manifestSummary(m) + ' · ready to find in ' + (this.sourceName || 'the org');
    }
    get manifestLineCls() {
        if (this.manifestFileError || this.manifest.error) {
            return 'rr-small rr-xml-line rr-xml-bad';
        }
        return 'rr-small rr-xml-line' + (this.manifest.empty ? ' rr-weak' : ' rr-xml-good');
    }
    handleManifest(event) {
        this.manifestText = event.target.value;
        this.manifestFileError = undefined;
    }
    /** Upload package.xml: the file's text goes in the box (nothing is sent until Next). */
    handleManifestFile(event) {
        const file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) {
            return;
        }
        if (file.size > MANIFEST_MAX) {
            this.manifestFileError = file.name + ' is too large (over 1 MB).';
            return;
        }
        const reader = new FileReader();
        reader.onload = () => {
            this.manifestText = String(reader.result || '');
            this.manifestFileError = undefined;
        };
        reader.onerror = () => {
            this.manifestFileError = file.name + ' couldn\u2019t be read.';
        };
        reader.readAsText(file);
    }
    get scanLabel() { return this.pickXml ? 'Next: find these in ' + (this.sourceName || 'the org') : 'Next: find changes'; }
    get manifestShown() { return this.pickXml && !!this.manifestMatch && !this.scanning; }
    get manifestEntries() { return manifestSummary(this.manifest); }
    get manifestFoundCount() { return this.manifestMatch ? this.manifestMatch.found : 0; }
    get manifestMissing() { return this.manifestMatch ? this.manifestMatch.missing : []; }
    get manifestMissingCount() { return this.manifestMissing.length; }
    get hasManifestMissing() { return this.manifestMissingCount > 0; }

    /**
     * Lists only the xml's types in the source org (any time, anyone, through the Metadata API even where source
     * tracking is on, since tracking holds only what changed) and keeps what the xml names; those come ticked.
     */
    async scanManifest(key) {
        this.manifestMatch = undefined;
        const manifest = this.manifest;
        const types = await describeTypes({ orgId: this.orgId });
        const folderTypes = new Set(types.folderTypes);
        this.allTypes = [...types.types, ...types.folderTypes].sort();
        const { listed, unknown } = typesToList(manifest, this.allTypes);
        const parts = listingParts(listed.filter((t) => !folderTypes.has(t)), listed.filter((t) => folderTypes.has(t)));
        this.scanTotal = Math.max(parts.length, 1);
        const listedRows = await this.runParts(parts);
        const match = matchManifest(manifest, listedRows, unknown);
        this.changes = mergeChanges([], match.found);
        this.selected = new Set(match.found.map((c) => c.key));
        this.manifestMatch = { found: match.found.length, missing: match.missing };
        this.tests = new Set(await this.findTests(match.found.filter((c) => c.type === 'ApexClass').map((c) => c.name)));
        this.inactive = new Set(await this.findInactive(match.found.filter((c) => c.type === 'ApexTrigger').map((c) => c.name)));
        this.cache[key] = { changes: this.changes, tests: this.tests, inactive: this.inactive, failures: this.scanFailures,
            selected: this.selected, manifestMatch: this.manifestMatch };
    }

    /** The sources to raise from (on the hub only). */
    loadPage() {
        this.loading = true;
        getStart()
            .then((s) => {
                this.start = s;
                const usable = this.envGroups.filter((g) => g.pickable > 0);
                if (usable.length === 1) {
                    this.envChoice = usable[0].value;
                }
                if (this._appendTo) {
                    this.loadAppend();
                } else if (this.pendingPick) {
                    this.applyPickStart();
                }
            })
            .catch((e) => {
                this.error = errorText(e);
            })
            .finally(() => {
                this.loading = false;
            });
    }

    // ---------- picks from the Sync status tab ----------

    /** Opens Select for the picked org (all time), with the title and manual steps the tab prefilled. */
    applyPickStart() {
        const pick = this.pendingPick;
        const group = this.envGroups.find((g) => g.cards.some((c) => c.id === pick.orgId && c.selectable));
        if (!group) {
            this.error = 'Changes can\'t be raised from that org here: pick a developer org (or use a hotfix from a stage).';
            this.pendingPick = undefined;
            return;
        }
        this.envChoice = group.value;
        this.orgId = pick.orgId;
        this.windowChoice = 'any';
        if (pick.title) {
            this.title = pick.title;
        }
        if (Array.isArray(pick.steps) && pick.steps.length) {
            this.manualSteps = pick.steps;
        }
        this.search = '';
        this.step = 'select';
        this.scan(false).then(() => this.applyPickSelect());
    }

    /** After the list is read: the picked changes are selected and the picked deletions join as deletions. */
    applyPickSelect() {
        const pick = this.pendingPick;
        this.pendingPick = undefined;
        if (!pick) {
            return;
        }
        const have = new Set(this.changes.map((c) => c.key));
        const found = (pick.keys || []).filter((k) => have.has(k));
        const missing = (pick.keys || []).length - found.length;
        const dels = (pick.deleted || []).map((k) => asDeletion({ key: k, type: k.substring(0, k.indexOf(':')),
            name: k.substring(k.indexOf(':') + 1), standard: false, deleted: true }));
        this.changes = mergeChanges(this.changes, dels);
        this.selected = new Set([...this.selected, ...found, ...dels.map((c) => c.key)]);
        const bits = [];
        if (found.length) {
            bits.push(found.length + (found.length === 1 ? ' change' : ' changes'));
        }
        if (dels.length) {
            bits.push(dels.length + (dels.length === 1 ? ' deletion' : ' deletions'));
        }
        this.deletionResult = (bits.length ? bits.join(' and ') + ' picked on the Sync status tab are selected.' : 'Nothing picked was found.')
            + (missing ? ' ' + missing + ' picked ' + (missing === 1 ? 'component isn\'t' : 'components aren\'t') + ' in the org\'s list any more.' : '');
        this.deletionResultBad = missing > 0;
    }

    // ---------- steps ----------

    get isOrigin() { return this.step === 'origin'; }
    get isSource() { return this.step === 'source'; }
    get originKicker() { return APP_NAME + ' hub · New release · step 1 of 6'; }
    /** The select step fits the screen: its lists scroll inside the card and the bar stays at the bottom. */
    get pageCls() { return 'rr-page slds-is-relative' + (this.isSelect ? ' rr-page-fit' : ''); }
    get sourceKicker() { return APP_NAME + ' hub · New release · step 2 of 6'; }
    get isSelect() { return this.step === 'select'; }
    get isReview() { return this.step === 'review'; }

    get pathSteps() {
        const order = ['origin', 'source', 'select', 'review', 'access', 'raise'];
        const labels = { origin: 'Where', source: 'Org', select: 'Select', review: 'Review', access: 'Profile access', raise: this.isAppend ? 'Add' : 'Raise' };
        const at = order.indexOf(this.step);
        // Append mode skips Where and Org (the release's own org and target) and Profile access (it went with the raise).
        const skipped = this.isAppend ? ['origin', 'source', 'access'] : [];
        return order.map((v, i) => ({
            key: v,
            label: skipped.includes(v) ? labels[v] : (i < at ? '✓ ' : i + 1 + ' ') + labels[v],
            cls: 'rr-step' + (skipped.includes(v) ? ' rr-step-skip' : (i < at ? ' rr-step-done' : i === at ? ' rr-step-now' : '')),
            current: i === at ? 'step' : null
        }));
    }
    get selectTitle() { return this.isAppend ? this.appendTitle : 'New release'; }

    // ---------- step 1: source ----------

    get problems() { return this.start ? this.start.problems : []; }
    get hasProblems() { return this.problems.length > 0; }
    get targetText() {
        if (this.appendInfo) {
            return this.appendInfo.targetName + ' · ' + this.appendInfo.targetBranch;
        }
        const t = this.raiseTarget;
        return t.name ? t.name + ' · ' + t.branch : 'not set';
    }
    get targetNote() { return this.raiseTarget.fromStage ? '(the next stop after ' + this.sourceName + ')' : '(the first stage of the route)'; }
    /** Build 55: where the picked org's releases go: the next stop for a stage that can raise releases, else the first stage. */
    get raiseTarget() {
        const own = this.start && this.start.raiseTargets && this.orgId ? this.start.raiseTargets[this.orgId] : null;
        if (own) {
            return { name: own.name, branch: own.branch, fromStage: true };
        }
        return { name: this.start && this.start.targetName, branch: this.start && this.start.targetBranch, fromStage: false };
    }
    get sourceBranch() { return this.sourceOrg ? this.sourceOrg.Branch__c : ''; }

    get orgCards() {
        const targets = (this.start && this.start.raiseTargets) || {};
        return ((this.start && this.start.developers) || []).map((d) => {
            const ready = d.Status__c === 'Connected';
            const on = d.Id === this.orgId;
            const into = targets[d.Id] ? targets[d.Id].name : this.start.targetName;
            return {
                id: d.Id,
                environment: d.Environment__c,
                name: d.Name,
                branch: d.Branch__c,
                note: ready
                    ? (targets[d.Id] ? 'Can raise releases' : (d.Source_Tracking__c === 'Available' ? 'Fast: source tracking' : 'Metadata API')) + (into ? ' · → ' + into : '')
                    : 'Not connected: check it on the Pipeline tab',
                showStatus: !ready,
                status: d.Status__c || 'Not checked',
                cls: 'rr-src' + (on ? ' rr-src-on' : '') + (ready ? '' : ' rr-src-off'),
                pressed: on ? 'true' : 'false',
                disabled: ready ? null : true
            };
        });
    }

    /** New Release groups the orgs by Salesforce environment, in Salesforce's own order. */
    get envGroups() {
        const cards = this.orgCards.map((c) => ({ ...c, selectable: true, statusCls: 'rr-pill rr-pill-wait' }));
        const picked = new Set(cards.map((c) => c.id));
        // The hub is production: releases end there, so it never shows as a place changes come from.
        // Back promote orgs only receive production's changes, so they aren't places changes come from either.
        ((this.start && this.start.routeStops) || []).filter((o) => !picked.has(o.Id) && o.Role__c !== 'Hub' && o.Role__c !== 'Back_Promote').forEach((o) => {
            cards.push({
                id: o.Id, name: o.Name, branch: o.Branch__c, environment: o.Environment__c, selectable: false, cls: 'rr-src rr-src-stop',
                note: 'Stage' + (o.Stage_Order__c ? ' ' + o.Stage_Order__c : '') + ' · releases arrive here'
            });
        });
        const groups = ENVIRONMENTS.map((e) => ({ ...e, cards: cards.filter((c) => c.environment === e.value) }));
        const unset = cards.filter((c) => !ENVIRONMENTS.some((e) => e.value === c.environment));
        if (unset.length) {
            groups.push({ value: 'none', label: 'Other orgs', hint: 'No sandbox type set. An admin sets it on the Pipeline tab (Edit org).', cards: unset });
        }
        return groups.map((g) => ({ ...g, key: 'env-' + g.value, empty: g.cards.length === 0,
            pickable: g.cards.filter((c) => c.selectable).length }));
    }

    /** Step 1: one tile per environment, with how many orgs changes can come from. */
    get envTiles() {
        return this.envGroups.map((g) => {
            const on = g.value === this.envChoice;
            const stops = g.cards.filter((c) => !c.selectable).map((c) => c.name);
            let count = g.pickable === 1 ? '1 org' : g.pickable + ' orgs';
            if (g.pickable === 0) {
                count = stops.length ? stops.join(', ') + ': releases arrive here' : 'None registered';
            }
            return { ...g, count, on: on ? 'true' : 'false', disabled: g.pickable === 0 ? true : null,
                cls: 'rr-tile' + (on ? ' rr-tile-on' : '') + (g.pickable === 0 ? ' rr-tile-off' : '') };
        });
    }
    get cantPickEnv() { return !this.envChoice || this.hasProblems; }
    handleEnv(event) {
        const next = event.currentTarget.dataset.value;
        if (next !== this.envChoice) {
            this.envChoice = next;
            this.orgId = undefined;
            this.compareTexts = {};
            this.raiseEdits = {};
        }
    }
    goSource() {
        const g = this.envGroups.find((x) => x.value === this.envChoice);
        const ready = g ? g.cards.filter((c) => c.selectable && !c.disabled) : [];
        if (!this.orgId && ready.length === 1) {
            this.orgId = ready[0].id;
        }
        this.orgSearch = '';
        this.step = 'source';
    }
    backToOrigin() {
        this.step = 'origin';
    }

    /** Step 2: the chosen environment's orgs, searchable by name or branch. */
    get envLabel() {
        const g = this.envGroups.find((x) => x.value === this.envChoice);
        return g ? g.label : '';
    }
    get sourceTitle() { return 'Which ' + this.envLabel + ' org?'; }
    get envOrgs() {
        const g = this.envGroups.find((x) => x.value === this.envChoice);
        return g ? g.cards.filter((c) => c.selectable) : [];
    }
    get matchingOrgs() {
        const q = this.orgSearch.trim().toLowerCase();
        return this.envOrgs.filter((c) => !q || (c.name || '').toLowerCase().includes(q) || (c.branch || '').toLowerCase().includes(q));
    }
    get orgRows() {
        return this.matchingOrgs.slice(0, ORG_LIMIT).map((c) => ({ ...c,
            rowCls: 'rr-org' + (c.id === this.orgId ? ' rr-org-on' : '') + (c.disabled ? ' rr-org-off' : '') }));
    }
    get showOrgSearch() { return this.envOrgs.length > 6; }
    get noOrgMatch() { return this.matchingOrgs.length === 0; }
    get orgCountText() {
        const all = this.envOrgs.length;
        const hits = this.matchingOrgs.length;
        if (hits > ORG_LIMIT) {
            return 'Showing ' + ORG_LIMIT + ' of ' + hits + ' matches. Type more of the name to narrow it.';
        }
        return hits === all ? all + (all === 1 ? ' org' : ' orgs') : hits + ' of ' + all + ' orgs';
    }
    handleOrgSearch(event) {
        this.orgSearch = (event.detail && event.detail.value) || '';
    }
    get orgShown() { return this.matchingOrgs.length; }
    get orgTotal() { return this.envOrgs.length; }
    get orgOverLimit() { return this.matchingOrgs.length > ORG_LIMIT; }
    /** Without the search box (6 orgs or fewer) the count shows as text. */
    get showOrgCount() { return !this.showOrgSearch && !this.orgOverLimit; }

    get noDevelopers() { return this.start && (this.start.developers || []).length === 0; }

    handleOrg(event) {
        if (this.orgId !== event.currentTarget.dataset.id) {
            this.compareTexts = {}; // build 55: what Compare read belongs to the org it read
            this.raiseEdits = {}; // build 65: and so do the edits made on it
        }
        this.orgId = event.currentTarget.dataset.id;
    }

    get windowButtons() {
        return WINDOWS.map((w) => ({ ...w, cls: 'rr-seg' + (w.value === this.windowChoice ? ' rr-seg-on' : ''),
            pressed: w.value === this.windowChoice ? 'true' : 'false' }));
    }

    get byButtons() {
        return [{ label: 'Me', value: 'me' }, { label: 'Anyone', value: 'anyone' }].map((b) => ({
            ...b, cls: 'rr-seg' + (b.value === this.changedBy ? ' rr-seg-on' : ''), pressed: b.value === this.changedBy ? 'true' : 'false' }));
    }

    get isSinceDate() { return this.windowChoice === 'date'; }

    handleWindow(event) { this.windowChoice = event.currentTarget.dataset.value; }
    handleSince(event) { this.sinceDate = event.target.value; }
    /** Today as yyyy-mm-dd in the user's time zone: changes can't come from the future. */
    get today() {
        const d = new Date();
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    get sinceInFuture() { return this.isSinceDate && !!this.sinceDate && this.sinceDate > this.today; }
    handleBy(event) { this.changedBy = event.currentTarget.dataset.value; }

    get cantScan() {
        if (this.pickXml) {
            return !this.orgId || this.hasProblems || !this.manifestReady;
        }
        return !this.orgId || this.hasProblems || (this.isSinceDate && !this.sinceDate) || this.sinceInFuture;
    }

    get sinceIso() {
        if (this.windowChoice === 'any' || this.pickXml) {
            return null;
        }
        if (this.windowChoice === 'date') {
            return this.sinceDate ? this.sinceDate + 'T00:00:00Z' : null;
        }
        const d = new Date(Date.now() - Number(this.windowChoice) * 86400000);
        return d.toISOString().replace(/\.\d{3}Z$/, 'Z');
    }

    get sourceOrg() {
        return ((this.start && this.start.developers) || []).find((d) => d.Id === this.orgId);
    }

    goSelect() {
        this.search = '';
        this.step = 'select';
        this.scan(false);
    }

    backToSource() {
        this.step = 'source';
    }

    // ---------- scanning ----------

    get cacheKey() {
        return this.pickXml ? this.orgId + '|xml|' + textKey(this.manifestText)
            : this.orgId + '|' + this.windowChoice + '|' + (this.sinceDate || '');
    }

    refresh() {
        this.scan(true);
    }

    async scan(force) {
        const key = this.cacheKey;
        if (!force && this.cache[key]) {
            this.changes = this.cache[key].changes;
            this.tests = this.cache[key].tests;
            this.inactive = this.cache[key].inactive || new Set();
            this.scanFailures = this.cache[key].failures || [];
            if (this.cache[key].manifestMatch) {
                this.manifestMatch = this.cache[key].manifestMatch;
                this.selected = new Set(this.cache[key].selected);
            }
            return;
        }
        this.scanning = true;
        this.scanErrors = [];
        this.scanFailures = [];
        this.changes = [];
        this.deletionResult = undefined;
        this.delState = undefined;
        this.scanDone = 0;
        const orgId = this.orgId;
        try {
            if (this.pickXml) {
                await this.scanManifest(key);
                return;
            }
            let found = [];
            if (this.sourceOrg && this.sourceOrg.Source_Tracking__c === 'Available') {
                this.scanTotal = 1;
                found = await this.readPages((cursor) => listTrackedPage({ orgId, sinceIso: this.sinceIso, cursor }));
                this.scanDone = 1;
            } else {
                const types = await describeTypes({ orgId });
                this.allTypes = [...types.types, ...types.folderTypes].sort();
                const parts = listingParts(types.types, types.folderTypes);
                this.scanTotal = parts.length;
                found = await this.runParts(parts);
            }
            this.changes = mergeChanges([], found.map(marked));
            this.tests = new Set(await this.findTests(found.filter((c) => c.type === 'ApexClass' && !c.deleted).map((c) => c.name)));
            this.inactive = new Set(await this.findInactive(found.filter((c) => c.type === 'ApexTrigger' && !c.deleted).map((c) => c.name)));
            this.cache[key] = { changes: this.changes, tests: this.tests, inactive: this.inactive, failures: this.scanFailures };
        } catch (e) {
            this.scanErrors = [...this.scanErrors, errorText(e)];
        } finally {
            this.scanning = false;
        }
    }

    /** Reads every page of a paged call, one after the other (each needs the previous page's cursor). */
    readPages(call, cursor = null, out = []) {
        return call(cursor).then((page) => {
            out.push(...(page.changes || []));
            return page.nextCursor ? this.readPages(call, page.nextCursor, out) : out;
        });
    }

    /** One listing part: types (listMetadata), a folder type (runs of folders) or custom fields (Tooling pages). */
    readPart(part) {
        const orgId = this.orgId;
        const sinceIso = this.sinceIso;
        if (part.kind === KIND_FOLDER) {
            return this.readPages((cursor) => listFolderPage({ orgId, type: part.types[0], pageJson: JSON.stringify({ sinceIso, cursor }) }));
        }
        if (part.kind === KIND_FIELDS) {
            return this.readPages((cursor) => listFieldPage({ orgId, sinceIso, cursor }));
        }
        return listChanges({ orgId, types: part.types, sinceIso });
    }

    /**
     * Runs the listing parts PARALLEL at a time. A failed part of several types is split into single types, a single type
     * is tried once more (custom fields then a page at a time through the Tooling API), and what still fails is listed
     * on the screen with Try again: never a silent gap.
     */
    async runParts(parts) {
        const results = [];
        const jobs = [];
        const add = (part) => {
            jobs.push(() => this.readPart(part)
                .then((found) => {
                    results.push(...found);
                    this.scanDone += 1;
                })
                .catch((e) => {
                    const next = afterFailure(part);
                    if (next) {
                        this.scanTotal += next.length - 1;
                        next.forEach(add);
                    } else {
                        this.scanDone += 1;
                        this.scanFailures = [...this.scanFailures, { key: part.key, label: part.label, reason: errorText(e), part }];
                    }
                }));
        };
        parts.forEach(add);
        await runPool(jobs, PARALLEL);
        return results;
    }

    get hasScanFailures() { return this.scanFailures.length > 0; }
    get scanFailureRows() {
        return this.scanFailures.map((f) => ({ key: f.key, text: 'Couldn\u2019t list ' + f.label + ': ' + f.reason }));
    }

    /** Try again on a listing part that failed: its changes join the list. */
    async retryScanPart(event) {
        const key = event.currentTarget.dataset.key;
        const failure = this.scanFailures.find((f) => f.key === key);
        if (!failure || this.retrying) {
            return;
        }
        this.retrying = true;
        this.scanFailures = this.scanFailures.filter((f) => f.key !== key);
        const found = await this.runParts([{ ...failure.part, attempt: 0 }]);
        this.changes = mergeChanges(this.changes, found.map(marked));
        const classes = found.filter((c) => c.type === 'ApexClass' && !c.deleted).map((c) => c.name);
        const triggers = found.filter((c) => c.type === 'ApexTrigger' && !c.deleted).map((c) => c.name);
        (await this.findTests(classes)).forEach((n) => this.tests.add(n));
        (await this.findInactive(triggers)).forEach((n) => this.inactive.add(n));
        this.tests = new Set(this.tests);
        this.inactive = new Set(this.inactive);
        if (this.cache[this.cacheKey]) {
            this.cache[this.cacheKey] = { changes: this.changes, tests: this.tests, inactive: this.inactive, failures: this.scanFailures };
        }
        this.retrying = false;
    }

    /** Which of these classes are tests, TEST_NAMES_PER_CALL names per call (their bodies are read), one after the other. */
    findTests(classNames) {
        const out = [];
        return chunks(classNames, TEST_NAMES_PER_CALL)
            .reduce((previous, c) => previous
                .then(() => detectTests({ orgId: this.orgId, classNames: c }))
                .then((found) => {
                    out.push(...found);
                }), Promise.resolve())
            .then(() => out);
    }

    /** Which of these triggers are inactive in the source org, 100 names per call; a failed read counts them as active. */
    findInactive(triggerNames) {
        const out = [];
        return chunks(triggerNames, 100)
            .reduce((previous, c) => previous
                .then(() => inactiveTriggers({ orgId: this.orgId, triggerNames: c }))
                .then((found) => {
                    out.push(...found);
                }), Promise.resolve())
            .then(() => out)
            .catch((e) => {
                this.scanErrors = [...this.scanErrors, 'Trigger status: ' + errorText(e)];
                return out;
            });
    }

    get scanPercent() { return this.scanTotal ? Math.round((this.scanDone / this.scanTotal) * 100) : 0; }
    get scanText() {
        return this.scanTotal > 1 ? 'Reading ' + this.sourceName + ': ' + this.scanDone + ' of ' + this.scanTotal + ' batches' : 'Reading ' + this.sourceName + '…';
    }
    get sourceName() {
        if (this.sourceOrg) {
            return this.sourceOrg.Name;
        }
        return this.appendInfo ? this.appendInfo.sourceName : '';
    }
    get hasScanErrors() { return this.scanErrors.length > 0; }
    get scanErrorText() {
        return this.scanErrors.length + (this.scanErrors.length === 1 ? ' batch' : ' batches') + ' couldn\'t be read: ' + this.scanErrors.slice(0, 3).join(' · ');
    }

    // ---------- step 2: select ----------

    get byMe() {
        const me = this.start ? this.start.hubUserName : null;
        // Deletions found from the branch have no author in the org, so Changed by doesn't hide them. A package.xml
        // decides by itself (build 67): Changed by doesn't apply.
        return (c) => this.pickXml || this.changedBy === 'anyone' || !me || c.modifiedBy === me || (c.deleted && !c.modifiedBy);
    }

    get pool() {
        const mine = this.byMe;
        return this.changes.filter((c) => mine(c) && (this.pickXml || this.show === 'both' || (this.show === 'standard') === c.standard));
    }

    get typeNav() {
        const pool = this.pool;
        const counts = {};
        pool.forEach((c) => {
            counts[c.type] = (counts[c.type] || 0) + 1;
        });
        const groups = {};
        Object.keys(counts).forEach((t) => {
            const g = groupOf(t);
            (groups[g] = groups[g] || []).push(t);
        });
        const order = ['Code', 'Automation', 'Data model', 'Access and UI', 'Other'];
        const nav = [{ key: 'g-all', isGroup: false, value: 'all', label: 'All changed', count: pool.length,
            cls: 'rr-type' + (this.typeFilter === 'all' ? ' rr-type-on' : ''), pressed: this.typeFilter === 'all' ? 'true' : 'false' }];
        const deletions = pool.filter((c) => c.deleted).length;
        if (deletions || this.typeFilter === 'deleted') {
            nav.push({ key: 'g-deleted', isGroup: false, value: 'deleted', label: 'Deleted', count: deletions,
                cls: 'rr-type rr-type-del' + (this.typeFilter === 'deleted' ? ' rr-type-on' : ''), pressed: this.typeFilter === 'deleted' ? 'true' : 'false' });
        }
        order.filter((g) => groups[g]).forEach((g) => {
            nav.push({ key: 'g-' + g, isGroup: true, label: g });
            groups[g].sort().forEach((t) => nav.push({ key: 't-' + t, isGroup: false, value: t, label: words(t), count: counts[t],
                cls: 'rr-type' + (this.typeFilter === t ? ' rr-type-on' : ''), pressed: this.typeFilter === t ? 'true' : 'false' }));
        });
        return nav;
    }

    handleType(event) {
        this.typeFilter = event.currentTarget.dataset.value;
        this.shown = PAGE;
    }

    get showButtons() {
        return SHOW.map((s) => ({ ...s, cls: 'rr-seg' + (s.value === this.show ? ' rr-seg-on' : ''), pressed: s.value === this.show ? 'true' : 'false' }));
    }

    handleShow(event) {
        this.show = event.currentTarget.dataset.value;
        this.shown = PAGE;
    }

    /** rlySearchBox above the table: filters the scanned changes on the page (paging and the type list stay). */
    handleSearch(event) {
        this.search = searchTerm(event.detail && event.detail.value);
        this.shown = PAGE;
    }

    /** "Clear search" in the empty table. */
    clearSearch() {
        clearSearchBox(this.template, 'c-rly-search-box.rr-search');
        this.search = '';
        this.shown = PAGE;
    }

    /** The changes under the type filter, before the search (the count's total). */
    get typePool() {
        return this.pool.filter((c) => this.typeFilter === 'all' || c.type === this.typeFilter || (this.typeFilter === 'deleted' && c.deleted));
    }
    get searchShown() { return this.filtered.length; }
    get searchTotal() { return this.typePool.length; }
    get searchNoMatch() { return this.noRows && !!this.search && this.typePool.length > 0; }
    get searchNoMatchText() { return 'No changes match \u2018' + this.search + '\u2019.'; }
    get plainNoRows() { return this.noRows && !this.searchNoMatch; }

    get filtered() {
        const q = this.search;
        return this.pool.filter((c) => (this.typeFilter === 'all' || c.type === this.typeFilter || (this.typeFilter === 'deleted' && c.deleted))
            && (!q || c.name.toLowerCase().includes(q) || c.type.toLowerCase().includes(q)));
    }

    get rows() {
        const locked = this.lockedKeys;
        return this.filtered.slice(0, this.shown).map((c) => {
            const inRelease = locked.has(c.key);
            const on = inRelease || this.selected.has(c.key);
            const isTest = !c.deleted && c.type === 'ApexClass' && this.tests.has(c.name);
            const changed = [c.modifiedOn ? new Date(c.modifiedOn).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '', c.modifiedBy || ''].join(' ').trim();
            return {
                ...c,
                nameParts: highlightParts(c.name, this.search),
                checked: on,
                rowCls: (inRelease ? 'rr-row-locked' : (on ? 'rr-row-on' : '')) + (c.deleted ? ' rr-row-del' : ''),
                inRelease,
                typeLabel: isTest ? 'Apex test class' : words(c.type),
                kind: c.standard ? 'Standard' : 'Custom',
                kindCls: 'rr-pill ' + (c.standard ? 'rr-pill-std' : 'rr-pill-custom'),
                when: c.modifiedOn ? new Date(c.modifiedOn).toLocaleDateString([], { month: 'short', day: 'numeric' }) : '',
                by: c.modifiedBy || '',
                changedText: changed,
                deleteText: c.deleted ? this.deleteFromText : '',
                stillText: c.deleted && c.stillIn ? 'Still in ' + this.sourceName : '',
                selLabel: inRelease ? c.name + ' is in ' + this.appendName : (c.deleted ? 'Delete ' : 'Select ') + c.name
            };
        });
    }

    get noRows() { return !this.scanning && this.filtered.length === 0; }
    get emptyText() {
        if (this.typeFilter === 'deleted') {
            return 'No deletions found in ' + this.sourceName + '.';
        }
        if (this.changes.length === 0) {
            return 'No changes found in ' + this.sourceName + ' for this period. Try Any time, or add a component by name.';
        }
        return this.changedBy === 'me' ? 'Nothing here changed by you. Switch Changed by to Anyone.' : 'Nothing matches.';
    }
    get hasMore() { return this.filtered.length > this.shown; }
    get moreLabel() { return 'Show ' + Math.min(PAGE, this.filtered.length - this.shown) + ' more'; }
    showMore() { this.shown += PAGE; }

    /** Select all ticks changes only: deletions are never ticked for the user, each one is ticked by hand. */
    get allShownChecked() {
        const rows = this.rows.filter((r) => !r.deleted && !r.inRelease);
        return rows.length > 0 && rows.every((r) => r.checked);
    }
    get noCheckAll() { return this.rows.every((r) => r.deleted || r.inRelease); }

    handleCheck(event) {
        const key = event.target.dataset.key;
        if (this.lockedKeys.has(key)) {
            event.target.checked = true; // already in the release: it can't be unticked
            return;
        }
        if (event.target.checked) {
            this.manualOnly = false;
        }
        const next = new Set(this.selected);
        if (event.target.checked) {
            next.add(key);
        } else {
            next.delete(key);
        }
        this.selected = next;
    }

    handleCheckAll(event) {
        if (event.target.checked) {
            this.manualOnly = false;
        }
        const next = new Set(this.selected);
        this.rows.filter((r) => !r.deleted && !r.inRelease).forEach((r) => (event.target.checked ? next.add(r.key) : next.delete(r.key)));
        this.selected = next;
    }

    // ---------- deletions ----------

    get target() { return this.raiseTarget.name || 'the target'; }
    get deleteFromText() { return 'Delete from ' + this.target; }
    get deletedGroupLabel() { return 'Deleted from ' + this.target; }
    get deletionResultCls() { return 'rr-msg rr-msg-inset ' + (this.deletionResultBad ? 'rr-msg-bad' : 'rr-msg-info'); }

    // ---------- add by name ----------

    /** The message when a component is picked to be added and to be deleted. */
    bothText(type, name) { return type + ' ' + name + ' is both added and deleted.'; }

    // ---------- the selection and the test rule ----------

    get selectedItems() {
        const byKey = new Map(this.changes.map((c) => [c.key, c]));
        const locked = this.lockedKeys;
        return [...this.selected].filter((k) => !locked.has(k)).map((k) => byKey.get(k)).filter(Boolean);
    }

    /** Apex that needs a test class: classes that aren't tests, and triggers that aren't switched off. */
    get apexItems() {
        return this.selectedItems.filter((c) => !c.deleted && ((c.type === 'ApexTrigger' && !this.inactive.has(c.name))
            || (c.type === 'ApexClass' && !this.tests.has(c.name))));
    }

    /** The selected triggers, each with its status in the source org. */
    get triggerItems() {
        return this.addedItems.filter((c) => c.type === 'ApexTrigger');
    }
    get inactiveItems() { return this.triggerItems.filter((c) => this.inactive.has(c.name)); }

    get testItems() {
        return this.selectedItems.filter((c) => !c.deleted && c.type === 'ApexClass' && this.tests.has(c.name));
    }

    get addedItems() { return this.selectedItems.filter((c) => !c.deleted); }
    get deletionItems() { return this.selectedItems.filter((c) => c.deleted); }
    get hasDeletions() { return this.deletionItems.length > 0; }
    /** Picked to be added and to be deleted: the hub refuses it, so it is shown before raising. */
    get bothItems() {
        const added = new Set(this.addedItems.map((c) => c.type + ':' + c.name));
        return this.deletionItems.filter((c) => added.has(c.type + ':' + c.name));
    }
    get bothError() {
        const b = this.bothItems;
        return b.length ? b.map((c) => this.bothText(c.type, c.name)).join(' ') : '';
    }

    /** Apex needs a test class: one picked now, or (adding to a release) one the release runs already. */
    get ruleBlocked() { return this.apexItems.length > 0 && this.testItems.length === 0 && this.appendTests.length === 0; }
    get ruleOk() { return this.apexItems.length > 0 && this.testItems.length > 0; }
    get selectedCount() { return this.selected.size; }
    get noneSelected() { return this.selected.size === 0; }
    get cantReview() {
        return this.manualOnly ? false : this.noneSelected || this.ruleBlocked || this.scanning || this.bothItems.length > 0;
    }

    // ---------- a release with only manual steps (no metadata) ----------

    /** "No metadata: only manual steps": Next with nothing selected; Review then needs at least one manual step. */
    manualOnly = false;
    handleManualOnly(event) {
        this.manualOnly = event.target.checked;
        if (this.manualOnly) {
            this.selected = new Set();
            this.drawerOpen = false;
        }
    }
    get manualOnlyHelp() {
        return 'For a change done by hand (for example profile access): no components, no Git branch, pull request or pipeline run. '
            + 'It is approved in ' + this.target + ' and the deployment team checks the steps off in each org.';
    }
    get manualStepCount() { return (this.manualSteps || []).length; }
    get needsManualStep() { return this.manualOnly && this.manualStepCount === 0; }

    get barCls() { return 'rr-bar' + (this.ruleBlocked || this.bothItems.length ? ' rr-bar-bad' : ''); }
    get barText() {
        if (this.isAppend && !this.selected.size) {
            return 'Nothing added yet · ' + this.lockedKeys.size + ' already in ' + this.appendName;
        }
        if (this.manualOnly) {
            return 'No metadata · only manual steps (add them on Review)';
        }
        const n = this.selected.size;
        const parts = [n + ' selected'];
        const d = this.deletionItems.length;
        if (d) {
            parts.push(d + (d === 1 ? ' deletion' : ' deletions'));
        }
        if (this.apexItems.length) {
            parts.push(this.apexItems.length + ' Apex');
            parts.push(this.testItems.length + (this.testItems.length === 1 ? ' test class' : ' test classes') + (this.ruleOk ? ' ✓' : ''));
        }
        return parts.join(' · ');
    }
    get ruleText() {
        return 'Apex selected without a test class. Tick the test class that covers it (or add it by name).';
    }
    get suggestions() {
        if (!this.ruleBlocked) {
            return [];
        }
        const names = this.apexItems.map((c) => c.name.toLowerCase());
        return this.changes
            .filter((c) => !c.deleted && c.type === 'ApexClass' && this.tests.has(c.name) && !this.selected.has(c.key)
                && names.some((n) => c.name.toLowerCase().includes(n)))
            .slice(0, 3)
            .map((c) => ({ key: c.key, name: c.name, addLabel: 'Add ' + c.name }));
    }
    get hasSuggestions() { return this.suggestions.length > 0; }

    addSuggestion(event) {
        this.selected = new Set([...this.selected, event.currentTarget.dataset.key]);
    }

    toggleDrawer() { this.drawerOpen = !this.drawerOpen; }
    get drawerLabel() { return this.drawerOpen ? 'Hide selection' : 'Show selection'; }
    /** The selection can be shown when something is picked, or (append mode) the release has components. */
    get drawerDisabled() { return this.noneSelected && !(this.isAppend && this.lockedKeys.size); }
    get showManualOnly() { return !this.isAppend; }

    get grouped() {
        const groups = {};
        this.addedItems.forEach((c) => {
            const label = c.type === 'ApexClass' && this.tests.has(c.name) ? 'Apex test class' : words(c.type);
            (groups[label] = groups[label] || []).push(c);
        });
        const out = Object.keys(groups).sort().map((g) => ({
            key: g,
            label: g + ' · ' + groups[g].length,
            labelCls: 'rr-label',
            chipCls: 'rr-chip',
            items: groups[g].map((c) => ({ key: c.key, name: c.name, removeLabel: 'Remove ' + c.name }))
        }));
        const del = this.deletionItems;
        if (this.isAppend) {
            out.unshift({ key: 'adding', label: 'Adding · ' + this.selectedItems.length, labelCls: 'rr-label', chipCls: 'rr-chip', items: [] });
        }
        if (del.length) {
            out.splice(this.isAppend ? 1 : 0, 0, {
                key: 'deleted',
                label: this.deletedGroupLabel + ' · ' + del.length,
                labelCls: 'rr-label rr-del',
                chipCls: 'rr-chip rr-chip-del',
                items: del.map((c) => ({ key: c.key, name: words(c.type) + ' ' + c.name, removeLabel: 'Don\'t delete ' + c.name }))
            });
        }
        if (this.isAppend) {
            out.unshift({
                key: 'in-release',
                label: 'Already in ' + this.appendName + ' · ' + this.lockedKeys.size,
                labelCls: 'rr-label',
                chipCls: 'rr-chip rr-chip-locked',
                locked: true,
                items: ((this.appendInfo && this.appendInfo.components) || []).map((c) => ({
                    key: 'in-' + c.type + ':' + c.name + (c.deleted ? ':del' : ''),
                    name: (c.deleted ? 'Delete ' : '') + c.name
                }))
            });
        }
        return out.map((g) => ({ ...g, removable: !g.locked }));
    }

    removeItem(event) {
        const next = new Set(this.selected);
        next.delete(event.currentTarget.dataset.key);
        this.selected = next;
    }

    clearSelection() {
        this.selected = new Set();
    }

    goReview() {
        this.drawerOpen = false;
        this.step = 'review';
        this.readFlows();
    }

    backToSelect() {
        this.search = '';
        this.step = 'select';
    }

    // ---------- step 3: review and raise ----------

    get scopeText() {
        const w = WINDOWS.find((x) => x.value === this.windowChoice);
        const when = this.windowChoice === 'date' ? 'changed since ' + (this.sinceDate || '…') : (w ? w.label.toLowerCase() : '');
        const by = ' · changed by ' + (this.changedBy === 'me' ? 'me' : 'anyone');
        return this.isAppend ? 'Changed ' + when.replace(/^last/, 'in the last') + by + ' · fixed to ' + this.appendName + '\'s route' : when + by;
    }

    get reviewRows() {
        return this.addedItems
            .map((c) => {
                const isTest = c.type === 'ApexClass' && this.tests.has(c.name);
                return {
                    key: c.key, name: c.name, typeLabel: isTest ? 'Apex test class' : words(c.type),
                    kind: c.standard ? 'Standard' : 'Custom', kindCls: 'rr-pill ' + (c.standard ? 'rr-pill-std' : 'rr-pill-custom'),
                    removeLabel: 'Remove ' + c.name, compareLabel: 'Compare ' + c.name,
                    subText: (isTest ? 'Apex test class' : words(c.type)) + ' · ' + (c.standard ? 'Standard' : 'Custom')
                        + (c.type === 'ApexTrigger' ? ' · ' + this.triggerStatus(c.name) : '')
                };
            })
            .sort((a, b) => (a.typeLabel + a.name).localeCompare(b.typeLabel + b.name));
    }

    get hasAdded() { return this.addedItems.length > 0; }

    // ---------- Apex triggers and deleted Apex: what the deploys do about tests ----------

    triggerStatus(name) { return this.inactive.has(name) ? 'Inactive' : 'Active'; }
    /** The hub (production) by name, for the test notes. */
    get productionName() {
        const hub = ((this.start && this.start.routeStops) || []).find((o) => o.Role__c === 'Hub');
        return hub ? hub.Name : 'production';
    }
    /** Each selected trigger's status in the source org: "OrderTrigger · Inactive: deploys switched off in SIT and PROD." */
    get triggerRows() {
        return this.triggerItems.map((c) => {
            const off = this.inactive.has(c.name);
            return {
                key: 'trg-' + c.name,
                text: c.name + ' · ' + (off ? 'Inactive: deploys switched off in ' + this.routeTargetsText + '.' : 'Active'),
                cls: off ? 'rr-msg rr-msg-wait' : 'rr-small rr-weak'
            };
        }).sort((a, b) => a.key.localeCompare(b.key));
    }
    get hasTriggerRows() { return !this.manualOnly && this.triggerItems.length > 0; }
    get deletedApex() {
        return this.deletionItems.filter((c) => c.type === 'ApexClass' || c.type === 'ApexTrigger');
    }
    get hasApexDeletionNote() { return !this.manualOnly && this.deletedApex.length > 0; }
    get apexDeletionNote() {
        return 'Deleting Apex: in ' + this.productionName + ' the org\'s local tests run (RunLocalTests) unless you pick test classes. Sandboxes skip tests.';
    }
    /** A deleted class whose test class (<Name>Test or <Name>_Test, in the list read from the org) isn't deleted too. */
    get testClassWarnings() {
        if (this.manualOnly) {
            return [];
        }
        const deleting = new Set(this.deletionItems.filter((c) => c.type === 'ApexClass').map((c) => c.name.toLowerCase()));
        const known = new Map();
        this.changes.filter((c) => c.type === 'ApexClass').forEach((c) => known.set(c.name.toLowerCase(), c.name));
        this.tests.forEach((n) => known.set(n.toLowerCase(), n));
        const out = [];
        this.deletionItems.filter((c) => c.type === 'ApexClass').forEach((c) => {
            [c.name + 'Test', c.name + '_Test'].forEach((t) => {
                const found = known.get(t.toLowerCase());
                if (found && !deleting.has(t.toLowerCase())) {
                    out.push({ key: 'tw-' + found, text: found + ' still refers to ' + c.name + ': delete it in this release too.' });
                }
            });
        });
        return out;
    }
    get reviewDeletions() {
        return this.deletionItems
            .map((c) => ({ key: c.key, name: c.name, subText: words(c.type) + ' · ' + this.deleteFromText + (c.stillIn ? ' · still in ' + this.sourceName + ': delete it there too' : ''),
                removeLabel: 'Don\'t delete ' + c.name, compareLabel: 'Compare ' + c.name }))
            .sort((a, b) => (a.subText + a.name).localeCompare(b.subText + b.name));
    }

    get reviewSummary() {
        if (this.isAppend) {
            return this.appendSummary;
        }
        if (this.manualOnly) {
            return 'Manual steps only';
        }
        const added = this.addedItems;
        const n = added.length;
        const types = new Set(added.map((c) => c.type)).size;
        const d = this.deletionItems.length;
        const parts = [];
        if (n || !d) {
            parts.push(n + (n === 1 ? ' component' : ' components') + ' of ' + types + (types === 1 ? ' type' : ' types'));
        }
        if (d) {
            parts.push(d + (d === 1 ? ' deletion' : ' deletions'));
        }
        return parts.join(' · ');
    }

    title = '';
    description = '';
    hotfix = false;
    hotfixReason = '';
    /** Manual steps for the release (RaiseRequest.manualSteps), from c-rly-manual-steps. */
    manualSteps = [];
    raising = false;
    raiseError;
    raisedId;

    get isRaised() { return this.step === 'raise'; }
    /** The target's branch, as the compare board names it (for example: main branch). */
    get targetBranchLabel() {
        const branch = this.raiseTarget.branch;
        return branch ? branch + ' branch' : this.targetText;
    }
    /** The provider's word for a pull request (merge request in GitLab); neutral when the provider isn't known. */
    get crWord() {
        const p = this.start && this.start.provider;
        if (p === 'GitLab') {
            return 'merge request';
        }
        return ['GitHub', 'Bitbucket', 'AzureDevOps', 'Azure DevOps'].includes(p) ? 'pull request' : 'change request';
    }
    get intoText() {
        if (this.manualOnly) {
            return 'Manual steps into ' + this.targetText + ': no ' + this.crWord + ', goes straight to approval';
        }
        const w = this.crWord;
        return w.charAt(0).toUpperCase() + w.slice(1) + ' into ' + this.targetText;
    }
    get raiseLabel() {
        if (this.raising) {
            return 'Raising…';
        }
        if (this.manualOnly) {
            return 'Raise manual steps';
        }
        return this.isHotfix ? 'Raise hotfix' : 'Raise ' + this.crWord;
    }
    get cantRaise() {
        if (this.isAppend) {
            return this.raising || this.hubCopy || this.noneSelected || this.ruleBlocked || this.bothItems.length > 0;
        }
        const content = this.manualOnly ? this.manualStepCount === 0 : this.noneSelected || this.ruleBlocked || this.bothItems.length > 0;
        return this.raising || this.hubCopy || content || !(this.title || '').trim()
            || (this.isHotfix && !(this.hotfixReason || '').trim()) || this.ticketsMissing;
    }
    /** Build 66: the admin made work items required and none is on the release yet (Raise stays off, the note says why). */
    get ticketsMissing() { return this.ticketsRequired && this.workItems.length === 0; }
    get reviewKicker() { return this.isAppend ? this.appendTitle + ' · Review' : 'New release · step 4 of 6 · Review'; }
    get reviewTitle() { return this.isAppend ? this.appendSummary + ' · the checks run again' : 'Review before raising'; }
    get showRaiseFields() { return !this.isAppend; }
    get raisedTitle() { return this.isAppend ? this.appendTitle : 'New release'; }
    get footText() {
        if (this.isAppend) {
            return 'Commits the changes to ' + this.appendName + '\'s branch; its ' + this.crWord + ' updates and the checks run again.';
        }
        if (this.ticketsMissing) {
            return 'Add at least one work item to raise: your admin made them required.';
        }
        return this.intoText + this.keepFootText;
    }

    // ---------- lines the branch has and the developer org lacks (build 60, D40) ----------

    /** c-rly-keep-lines's state, kept while the steps change; removeOnPurpose is what the raise sends. */
    keepState;
    removeOnPurpose = [];
    keepCounts = { kept: 0, removed: 0 };

    get showKeepLines() { return !this.isAppend && !this.manualOnly && this.hasAdded; }
    /** The components Review reads lines of (the panel reads again only when the list itself changes). */
    get keepItems() { return this.addedItems.map((c) => ({ type: c.type, name: c.name })); }
    get keepFootText() {
        const { kept, removed } = this.keepCounts;
        if (!this.showKeepLines || (!kept && !removed)) {
            return '';
        }
        return ' · keeps ' + kept + (kept === 1 ? ' line' : ' lines') + (removed ? ', removes ' + removed + ' on purpose' : '');
    }

    handleKeepChange(event) {
        const d = event.detail || {};
        this.keepState = d.state;
        this.removeOnPurpose = Array.isArray(d.removeOnPurpose) ? d.removeOnPurpose : [];
        this.keepCounts = { kept: d.kept || 0, removed: d.removed || 0 };
    }
    get submitLabel() { return this.isAppend ? this.appendLabel : 'Next: profile access'; }

    // ---------- the hotfix flag ----------

    /** Only users with the Hotfix permission can flag a hotfix (Start.canHotfix). */
    get canHotfix() { return !!(this.start && this.start.canHotfix); }
    get isHotfix() { return this.canHotfix && this.hotfix; }
    /** The stop after the first stage (where a hotfix is promoted to next), from the route's stops. */
    get nextStopName() {
        const stops = ((this.start && this.start.routeStops) || []).filter((o) => o.Role__c === 'Stage' || o.Role__c === 'Hub')
            .map((o) => ({ name: o.Name, order: o.Role__c === 'Hub' ? Number.MAX_SAFE_INTEGER : Number(o.Stage_Order__c || 0) }))
            .sort((a, b) => a.order - b.order);
        const i = stops.findIndex((o) => o.name === this.raiseTarget.name);
        return i >= 0 && i + 1 < stops.length ? stops[i + 1].name : '';
    }
    get hotfixHelp() {
        const target = this.raiseTarget.name || 'the first stage';
        const next = this.nextStopName;
        return 'Goes to ' + target + ' like any release (scan, check-only deploy, tests, approval). After approval it can be promoted to '
            + (next || 'the next stop') + ' on its own.';
    }
    // A toggle chip like the other options (build 52; was a checkbox).
    handleHotfix() {
        this.hotfix = !this.hotfix;
    }
    get hotfixChipCls() { return 'rr-tchip' + (this.isHotfix ? ' rr-tchip-on' : ''); }
    get hotfixPressed() { return this.isHotfix ? 'true' : 'false'; }
    get hotfixChipText() { return this.isHotfix ? 'This is a hotfix ✓' : 'This is a hotfix'; }
    handleHotfixReason(event) {
        this.hotfixReason = event.target.value;
    }
    // ---------- manual steps ----------

    /** The route's orgs (stages and the hub), offered under Pick orgs for a manual step. */
    get routeOrgNames() {
        return ((this.start && this.start.routeStops) || []).map((o) => o.Name);
    }
    handleManualSteps(event) {
        this.manualSteps = event.detail.steps || [];
    }
    get testRunCls() { return 'rr-msg ' + (!this.manualOnly && (this.ruleBlocked || this.bothItems.length) ? 'rr-msg-bad' : 'rr-msg-info'); }

    handleTitle(event) { this.title = event.target.value; }
    handleDescription(event) { this.description = event.target.value; }
    /** The release's tickets (build 40, Work items). */
    workItems = [];
    /** Build 66: set by the ticket input once it has read the settings. */
    ticketsRequired = false;
    handleWorkItems(event) { this.workItems = event.detail.value; }
    handleTicketsReady(event) { this.ticketsRequired = !!(event.detail && event.detail.required); }

    get testRunText() {
        if (this.manualOnly) {
            return 'Manual steps only. Not needed: retrieve, Git branch, ' + this.crWord + ', pipeline run, code scan and validation. '
                + 'It goes to approval in ' + this.target + ', then the deployment team does the steps in order in each org.';
        }
        if (this.bothItems.length) {
            return this.bothError;
        }
        if (this.ruleBlocked) {
            return this.ruleText;
        }
        if (this.isAppend && !this.testItems.length && this.appendTests.length) {
            return 'Tests: ' + this.appendTests.join(', ') + ' (already in ' + this.appendName + '), in every org it deploys to.';
        }
        if (this.isAppend && this.testItems.length) {
            return 'Tests: ' + [...new Set([...this.appendTests, ...this.testItems.map((t) => t.name)])].join(', ') + ' (RunSpecifiedTests) in every org it deploys to.';
        }
        if (!this.apexItems.length) {
            const apexGone = this.deletedApex.length > 0;
            if (this.inactiveItems.length && !this.testItems.length) {
                return 'Only inactive triggers: no test class needed. ' + this.productionName + ' runs the local tests (RunLocalTests), as Salesforce requires; sandboxes run none (NoTestRun).';
            }
            return apexGone
                ? 'No Apex added: deploys run without tests (NoTestRun). Deleting Apex from production runs the local tests (RunLocalTests), as Salesforce requires.'
                : 'No Apex in this release: deploys run without tests (NoTestRun).';
        }
        return 'Runs ' + this.testItems.map((t) => t.name).join(', ') + ' (RunSpecifiedTests) in every org it deploys to. Each Apex class and trigger needs 75% coverage.';
    }

    // ---------- compare before raising (board HubCompare): DEV1 now against the target branch ----------

    compareOpen = false;
    /** Type:Name of the component the compare dialog opens on. */
    compareKey;

    get canCompare() { return !this.manualOnly && (this.hasAdded || this.hasDeletions); }
    get compareTargetName() {
        return (this.isAppend ? this.appendInfo && this.appendInfo.targetName : this.raiseTarget.name) || 'the target';
    }
    get compareTargetBranch() {
        return (this.isAppend ? this.appendInfo && this.appendInfo.targetBranch : this.raiseTarget.branch) || '';
    }
    get compareNote() {
        return 'Compare reads the components from ' + this.sourceName + ' now and the files on the ' + this.compareTargetBranch + ' branch.'
            + (this.canEditBeforeRaise ? ' To settle a conflict, edit a file there before raising.' : '');
    }
    /** What the dialog compares, in the list's order: what the release brings, then what it deletes. */
    get compareItems() {
        const byKey = new Map(this.selectedItems.map((c) => [c.key, c]));
        return [...this.reviewRows, ...this.reviewDeletions]
            .map((r) => byKey.get(r.key))
            .filter(Boolean)
            .map((c) => ({ type: c.type, name: c.name, deleted: !!c.deleted, typeLabel: words(c.type) }));
    }
    /** Compare on a row (selection key) or on a flow (Type:Name). */
    openCompare(event) {
        const key = event.currentTarget.dataset.key;
        const c = this.selectedItems.find((x) => x.key === key);
        this.compareKey = c ? c.type + ':' + c.name : key;
        this.compareOpen = true;
    }
    openCompareAll() {
        this.compareKey = undefined;
        this.compareOpen = true;
    }
    // ---------- edited before raising (build 65, board "Release Relay build 65" a) ----------

    /** Files edited in Compare before raising, by path: { key (Type:Name), path, content }. Never on Add to a release. */
    raiseEdits = {};
    get canEditBeforeRaise() { return !this.isAppend && !this.manualOnly; }
    /** What Compare shows as edited: { path: content }. */
    get compareEdits() {
        const out = {};
        Object.values(this.raiseEdits).forEach((e) => { out[e.path] = e.content; });
        return out;
    }
    handleCompareEdit(event) {
        const d = (event && event.detail) || {};
        if (!d.path) {
            return;
        }
        const next = { ...this.raiseEdits };
        if (d.content === null || d.content === undefined) {
            delete next[d.path];
        } else {
            next[d.path] = { key: d.key, path: d.path, content: d.content };
        }
        this.raiseEdits = next;
    }
    /** The edits whose component the release still brings (a component taken off drops its edits). */
    get keptEdits() {
        const added = new Set(this.addedItems.map((c) => c.type + ':' + c.name));
        return Object.values(this.raiseEdits).filter((e) => added.has(e.key));
    }
    get hasRaiseEdits() { return this.canEditBeforeRaise && this.keptEdits.length > 0; }
    get raiseEditRows() {
        return this.keptEdits
            .slice()
            .sort((a, b) => a.path.localeCompare(b.path))
            .map((e) => ({ path: e.path, name: e.path.substring(e.path.lastIndexOf('/') + 1), undoLabel: 'Undo the edit of ' + e.path }));
    }
    get raiseEditsLabel() {
        const n = this.keptEdits.length;
        return 'Edited before raising (' + n + (n === 1 ? ' file)' : ' files)');
    }
    undoRaiseEdit(event) {
        const path = event.currentTarget.dataset.path;
        const next = { ...this.raiseEdits };
        delete next[path];
        this.raiseEdits = next;
    }

    closeCompare(event) {
        this.compareOpen = false;
        const files = event && event.detail && Array.isArray(event.detail.files) ? event.detail.files : [];
        if (files.length) {
            const next = { ...this.compareTexts };
            files.forEach((f) => {
                next[f.key] = (next[f.key] || []).filter((x) => x.path !== f.path).concat([f]);
            });
            this.compareTexts = next;
        }
    }

    // ---------- package references (build 55, board "Package-aware releases" c) ----------

    /** Files Compare read, by Type:Name: [{ path, branch (the target branch's copy), org (the source org's copy) }]. */
    compareTexts = {};
    showPackageLines = false;

    /** Every org's namespaces (RlyReleaseStart.packages): empty when no org has a managed package. */
    get pkgOrgs() { return (this.start && this.start.packages) || []; }
    get knownNamespaces() {
        const out = new Set();
        this.pkgOrgs.forEach((o) => (o.has || []).forEach((ns) => out.add(ns)));
        return Array.from(out).sort();
    }
    pkgOrgByName(name) { return this.pkgOrgs.find((o) => o.name === name); }
    /** Whether an org has a namespace; null when its packages were never read. */
    orgHas(name, ns) {
        const o = this.pkgOrgByName(name);
        if (!o || !o.checked) {
            return null;
        }
        return (o.has || []).includes(ns);
    }
    /** The columns: the source org, then the target and every later stop on the route. */
    get packageColumns() {
        const stops = this.routeTargets;
        const at = stops.indexOf(this.compareTargetName);
        const later = at >= 0 ? stops.slice(at) : [this.compareTargetName];
        return [this.sourceName].concat(later.filter((n) => n !== this.sourceName));
    }
    /** Lines that reference the namespace: ns__Name, or ns.Class at the start of a value. */
    refLines(text, ns) {
        if (typeof text !== 'string' || !text) {
            return [];
        }
        const re = new RegExp('(\\b' + ns + '__\\w)|(>\\s*' + ns + '\\.\\w)', 'i');
        return text.split('\n').map((l, i) => ({ n: i + 1, text: l.trim() })).filter((l) => re.test(l.text));
    }
    /** One row per component and namespace found: in its name (a package's own component) or in the files Compare read. */
    get packageRows() {
        const known = this.knownNamespaces;
        if (!known.length || this.manualOnly) {
            return [];
        }
        const source = this.sourceName;
        const rows = [];
        this.addedItems.forEach((c) => {
            const key = c.type + ':' + c.name;
            const texts = this.compareTexts[key] || [];
            known.forEach((ns) => {
                const whole = new RegExp('(^|[^A-Za-z0-9_])' + ns + '(__|\\.)', 'i').test(c.name);
                const sourceHas = this.orgHas(source, ns);
                const lines = [];
                texts.forEach((f) => this.refLines(sourceHas === false ? f.branch : f.org, ns).forEach((l) => lines.push(l)));
                if (!whole && !lines.length) {
                    return;
                }
                rows.push({
                    key: 'pk-' + key + '-' + ns, file: c.name + ' (' + words(c.type) + ')', ns, whole, count: lines.length,
                    kept: sourceHas === false && !whole ? lines.length : 0,
                    lines: lines.slice(0, 20).map((l, i) => ({ key: 'l' + i, text: l.n + ': ' + l.text })),
                    cells: this.packageColumns.map((name) => this.packageCell(name, ns, name === source, whole))
                });
            });
        });
        return rows;
    }
    packageCell(name, ns, isSource, whole) {
        const has = this.orgHas(name, ns);
        const key = 'c-' + name;
        if (has === null) {
            return { key, text: 'Not read', cls: 'rr-pill rr-pill-none' };
        }
        if (isSource) {
            return has ? { key, text: 'From here', cls: 'rr-pill rr-pill-none' } : { key, text: 'Kept · left out', cls: 'rr-pill rr-pill-wait' };
        }
        if (!has) {
            return { key, text: whole ? 'Left out (component)' : 'Left out', cls: 'rr-pill rr-pill-wait' };
        }
        return { key, text: 'Sent', cls: 'rr-pill rr-pill-ok' };
    }
    get hasPackageBox() { return this.knownNamespaces.length > 0 && !this.manualOnly && this.addedItems.length > 0; }
    get hasPackageRows() { return this.packageRows.length > 0; }
    get packageHeaders() { return this.packageColumns.map((n) => ({ key: 'ph-' + n, name: n })); }
    get packageCountText() {
        const rows = this.packageRows;
        const files = new Set(rows.map((r) => r.file)).size;
        const refs = rows.reduce((n, r) => n + r.count, 0);
        return files + (files === 1 ? ' file' : ' files') + ' · ' + refs + (refs === 1 ? ' reference' : ' references');
    }
    /** Not every component's files were read yet: Compare reads them (and keeps them for this box). */
    get packageNeedsCompare() {
        return this.addedItems.some((c) => !this.compareTexts[c.type + ':' + c.name]);
    }
    get packageCompareText() {
        return 'Package references inside files are found in what Compare reads. Open Compare to read '
            + (Object.keys(this.compareTexts).length ? 'the rest of the files.' : 'the files.');
    }
    /** The amber note per namespace the source org lacks: its references are kept from the target branch. */
    get packageKeptNotes() {
        const byNs = {};
        this.packageRows.filter((r) => r.kept > 0).forEach((r) => { byNs[r.ns] = (byNs[r.ns] || 0) + r.kept; });
        return Object.keys(byNs).sort().map((ns) => {
            const owner = this.packageColumns.find((n) => this.orgHas(n, ns) === true);
            return {
                key: 'pkn-' + ns,
                lead: 'Kept ' + byNs[ns] + (byNs[ns] === 1 ? ' reference' : ' references') + ' to package ' + ns,
                text: ' from the ' + this.compareTargetBranch + ' branch: ' + this.sourceName + ' doesn\'t have it, so this release can\'t remove them. '
                    + 'To remove one, raise from an org that has the package' + (owner ? ' (' + owner + ')' : '') + '.'
            };
        });
    }
    get packageLinesLabel() { return this.showPackageLines ? 'Hide lines' : 'Show lines'; }
    get packageLinesPressed() { return this.showPackageLines ? 'true' : 'false'; }
    togglePackageLines() { this.showPackageLines = !this.showPackageLines; }

    // ---------- Delete from the branch (build 37.1, board "Delete from the branch") ----------

    branchDeleteOpen = false;

    /** Any developer org: pick components on the target's branch to delete, whether the org still has them or not. */
    get canDeleteFromBranch() { return !!this.sourceOrg && !!this.compareTargetBranch; }
    get branchDeleteLabel() { return 'Delete from ' + this.compareTargetBranch + ' branch\u2026'; }
    /** Type:Name of what the release has already or has selected (added or deleted): the window says In release. */
    get takenKeys() {
        const keys = new Set();
        [...this.lockedKeys, ...this.selected].forEach((k) => keys.add(k.startsWith('del|') ? k.substring(4) : k));
        return [...keys];
    }
    openBranchDelete() {
        this.branchDeleteOpen = true;
    }
    closeBranchDelete() {
        this.branchDeleteOpen = false;
    }
    /** The chosen components join the list as deletions, selected. */
    addFromBranch(event) {
        const items = (event.detail && event.detail.items) || [];
        const found = items.map((i) => asDeletion({ key: i.type + ':' + i.name, type: i.type, name: i.name, standard: false, deleted: true, stillIn: !!i.stillIn }));
        this.changes = mergeChanges(this.changes, found);
        if (this.cache[this.cacheKey]) {
            this.cache[this.cacheKey] = { ...this.cache[this.cacheKey], changes: this.changes };
        }
        this.selected = new Set([...this.selected, ...found.map((c) => c.key)]);
        this.branchDeleteOpen = false;
        if (found.length) {
            const still = found.filter((c) => c.stillIn).length;
            this.deletionResult = found.length + (found.length === 1 ? ' deletion' : ' deletions') + ' added from the ' + this.compareTargetBranch + ' branch.'
                + (still ? ' ' + still + ' still in ' + this.sourceName + ': delete ' + (still === 1 ? 'it' : 'them') + ' there too, or a later release can bring ' + (still === 1 ? 'it' : 'them') + ' back.' : '');
            this.deletionResultBad = false;
            this.typeFilter = 'deleted';
        }
    }

    // ---------- flows: versions and the After deploy choice (board HubApprovalFlowsEvidence 2) ----------

    /** RlyChangesController.flowVersions: FlowInfo by flow name, read from the source org when Review opens. */
    flowInfo = {};
    flowsLoading = false;
    flowsError;
    /** The After deploy choice per flow name (Keep by default), sent as RaiseRequest.flowChoices. */
    flowPicks = {};

    get flowNames() {
        if (this.manualOnly || this.isAppend) {
            return [];
        }
        return [...new Set(this.addedItems.filter((c) => c.type === 'Flow').map((c) => c.name))].sort();
    }
    get hasFlows() { return this.flowNames.length > 0; }
    get flowCountText() { const n = this.flowNames.length; return n + (n === 1 ? ' flow' : ' flows'); }

    readFlows() {
        const names = this.flowNames;
        if (!names.length || !this.orgId) {
            return;
        }
        this.flowsLoading = true;
        this.flowsError = undefined;
        const next = {};
        // FLOW_NAMES_PER_CALL names per call (they go in the query), one call after the other.
        chunks(names, FLOW_NAMES_PER_CALL)
            .reduce((previous, c) => previous
                .then(() => flowVersions({ orgId: this.orgId, names: c }))
                .then((list) => {
                    (list || []).forEach((f) => {
                        next[f.name] = f;
                    });
                }), Promise.resolve())
            .then(() => {
                this.flowInfo = next;
            })
            .catch((e) => {
                this.flowInfo = {};
                this.flowsError = 'Couldn\'t read the flow versions from ' + this.sourceName + ': ' + errorText(e);
            })
            .finally(() => {
                this.flowsLoading = false;
            });
    }

    /** The stages and the hub the release deploys to, in route order. */
    get routeTargets() {
        return ((this.start && this.start.routeStops) || []).filter((o) => o.Role__c === 'Stage' || o.Role__c === 'Hub')
            .map((o) => ({ name: o.Name, order: o.Role__c === 'Hub' ? Number.MAX_SAFE_INTEGER : Number(o.Stage_Order__c || 0) }))
            .sort((a, b) => a.order - b.order)
            .map((o) => o.name);
    }
    get routeTargetsText() {
        const names = this.routeTargets;
        if (names.length < 2) {
            return names[0] || 'each org';
        }
        return names.slice(0, -1).join(', ') + ' and ' + names[names.length - 1];
    }
    get flowsKicker() {
        const from = this.flowsLoading ? 'Reading versions from ' + this.sourceName + '…' : 'Versions read from ' + this.sourceName + ' just now.';
        return from + ' Choose what happens to each flow after it\'s deployed to ' + this.routeTargetsText + '.';
    }
    get flowChoiceOptions() {
        const src = this.sourceName || 'the developer org';
        return [
            { label: 'Keep as in ' + src, value: FLOW_KEEP },
            { label: 'Activate in each org', value: FLOW_ACTIVATE },
            { label: 'Leave inactive: add a manual step to activate', value: FLOW_INACTIVE }
        ];
    }

    get flowRows() {
        return this.flowNames.map((name) => {
            const f = this.flowInfo[name];
            const choice = this.flowPicks[name] || FLOW_KEEP;
            const status = f && f.latestStatus;
            const draft = !!f && status !== 'Active';
            let where = 'in ' + this.sourceName;
            if (draft) {
                where += f.active ? ' · active: Version ' + f.active : ' · no active version';
            }
            return {
                name,
                choice,
                versionText: f ? 'Version ' + f.latest + ' · ' + (FLOW_STATUS_LABEL[status] || status || 'Unknown') : (this.flowsLoading ? 'Reading…' : 'Version unknown'),
                versionCls: (f && FLOW_STATUS_CLS[status]) || 'rr-pill rr-pill-none',
                where: f ? where : '',
                draftText: draft && choice !== FLOW_ACTIVATE
                    ? 'Version ' + f.latest + ' is a draft. It deploys inactive: ' + this.routeTargetsText + ' keep running their current version unless you choose Activate.'
                    : '',
                stepText: choice === FLOW_INACTIVE
                    ? 'Adds manual step “Activate flow ' + name + '” · Setup · After deploy · every org. It shows on the release\'s Manual steps once raised.'
                    : '',
                groupLabel: 'After deploy: ' + name,
                compareKey: 'Flow:' + name,
                compareLabel: 'Compare ' + name
            };
        });
    }

    handleFlowChoice(event) {
        this.flowPicks = { ...this.flowPicks, [event.target.dataset.name]: event.detail.value };
    }

    /** RaiseRequest.flowChoices: one {name, choice} per selected flow. */
    get flowChoices() {
        return this.flowNames.map((name) => ({ name, choice: this.flowPicks[name] || FLOW_KEEP }));
    }

    // ---------- approval preview: the first stage's approval rule (RLY_Org__c.Approval_Rule__c / Approval_Types__c) ----------

    get targetStop() {
        const name = this.raiseTarget.name;
        return ((this.start && this.start.routeStops) || []).find((o) => o.Name === name);
    }

    /** The release's kinds of change, as RlyApprovalRules buckets them. */
    get releaseBuckets() {
        const out = new Set(this.addedItems.map((c) => TYPE_BUCKETS[c.type] || 'Other'));
        if (this.deletionItems.length) {
            out.add('Deletions');
        }
        if ((this.manualSteps || []).length || this.flowChoices.some((f) => f.choice === FLOW_INACTIVE)) {
            out.add('Manual_Steps');
        }
        if (this.isHotfix) {
            out.add('Hotfix');
        }
        return out;
    }

    get approvalPreview() {
        const t = this.targetStop;
        if (!t || !t.Approval_Rule__c) {
            return '';
        }
        if (t.Approval_Rule__c === 'Never') {
            return this.manualOnly ? 'Approved automatically on raise (' + t.Name + '\'s rule: Never); then the deployment team does the steps.'
                : 'Approved automatically when the checks pass (' + t.Name + '\'s rule: Never).';
        }
        if (t.Approval_Rule__c !== 'Selected_Types') {
            return 'Always needs approval in ' + t.Name + '.';
        }
        const ticked = String(t.Approval_Types__c || '').split(';');
        const hits = Object.keys(BUCKET_WORDS).filter((b) => ticked.includes(b) && this.releaseBuckets.has(b)).map((b) => BUCKET_WORDS[b]);
        if (!hits.length) {
            return 'Approved automatically when the checks pass: nothing in this release needs approval in ' + t.Name + '.';
        }
        const list = hits.length > 1 ? hits.slice(0, -1).join(', ') + ' and ' + hits[hits.length - 1] : hits[0];
        return 'Needs approval: contains ' + list + '.';
    }
    get approvalPreviewLead() { return 'Approval in ' + (this.targetStop ? this.targetStop.Name : '') + ': '; }
    get approvalPreviewRule() {
        const t = this.targetStop;
        const labels = { Always: 'Always', Selected_Types: 'Only when the release contains…', Never: 'Never' };
        return t ? ' (' + t.Name + '\'s rule: ' + (labels[t.Approval_Rule__c] || t.Approval_Rule__c) + ')' : '';
    }

    /** Review's main button: in append mode add to the release; else on to Profile access (build 58). */
    submit() {
        if (this.isAppend) {
            this.addToRelease();
        } else {
            this.goAccess();
        }
    }

    // ---------- step 5: profile access (build 58) ----------

    /** c-rly-profile-access's state, kept while the steps change; profileAccess is what the raise sends. */
    accessState;
    profileAccess = [];

    get isAccess() { return this.step === 'access'; }
    get accessKicker() { return 'New release · step 5 of 6 · Profile access'; }
    get accessComponents() { return this.manualOnly ? [] : this.addedItems.map((c) => ({ type: c.type, name: c.name })); }
    get accessRowCount() { return (this.profileAccess || []).reduce((n, p) => n + p.rows.length, 0); }
    get hasAccessRows() { return this.accessRowCount > 0; }
    get accessSummary() {
        const n = this.accessRowCount;
        return n ? n + (n === 1 ? ' row' : ' rows') + ' in ' + this.profileAccess.length + (this.profileAccess.length === 1 ? ' profile' : ' profiles')
            : 'Nothing set: skip to raise without profile changes';
    }
    get accessRaiseLabel() {
        const n = this.accessRowCount;
        return this.raising ? 'Raising…' : this.raiseLabel + ' with ' + n + (n === 1 ? ' access row' : ' access rows');
    }

    goAccess() {
        this.raiseError = undefined;
        this.step = 'access';
    }

    backToReview() {
        this.raiseError = undefined;
        this.step = 'review';
    }

    handleAccessChange(event) {
        this.accessState = event.detail.state;
        this.profileAccess = event.detail.profileAccess || [];
    }

    skipAndRaise() {
        this.raise(false);
    }

    raiseWithAccess() {
        this.raise(true);
    }

    /** Append mode: retrieves the picked changes and adds them to the release (the checks run again). */
    async addToRelease() {
        this.raising = true;
        this.raiseError = undefined;
        try {
            const request = {
                releaseId: this.appendInfo.releaseId,
                items: this.addedItems.map((c) => this.itemOf(c)),
                deletions: this.deletionItems.map((c) => ({ type: c.type, name: c.name })),
                testClasses: this.testItems.map((t) => t.name)
            };
            await appendChanges({ requestJson: JSON.stringify(request) });
            // Back to the release's own page (header "Release · REL-x", no stepper): its status shows the add (build 52).
            const releaseId = this._appendTo;
            this.appendDoneFor = releaseId;
            this.leaveAppend();
            this[NavigationMixin.Navigate]({
                type: 'standard__navItemPage',
                attributes: { apiName: RELEASES_TAB },
                state: { c__release: releaseId }
            }, true);
        } catch (e) {
            this.raiseError = errorText(e);
        } finally {
            this.raising = false;
        }
    }

    /** RaiseRequest.Item: inactive marks a trigger switched off in the source org (no test class needed). */
    itemOf(c) {
        return { type: c.type, name: c.name, deleted: false, standard: !!c.standard, inactive: c.type === 'ApexTrigger' && this.inactive.has(c.name) };
    }

    async raise(withAccess) {
        this.raising = true;
        this.raiseError = undefined;
        try {
            const only = this.manualOnly;
            const items = only ? [] : this.addedItems.map((c) => this.itemOf(c));
            const deletions = only ? [] : this.deletionItems.map((c) => ({ type: c.type, name: c.name }));
            const request = {
                sourceOrgId: this.orgId,
                title: this.title.trim(),
                description: this.description,
                items,
                deletions,
                testClasses: only ? [] : this.testItems.map((t) => t.name),
                isHotfix: this.isHotfix,
                hotfixReason: this.isHotfix ? this.hotfixReason.trim() : null,
                manualSteps: this.manualSteps,
                flowChoices: only ? [] : this.flowChoices,
                workItems: this.workItems,
                profileAccess: withAccess ? this.profileAccess : [],
                removeOnPurpose: only ? [] : this.removeOnPurpose,
                edits: only || !this.canEditBeforeRaise ? [] : this.keptEdits.map((e) => ({ path: e.path, content: e.content }))
            };
            this.raisedId = await raiseRelease({ requestJson: JSON.stringify(request) });
            this.step = 'raise';
        } catch (e) {
            this.raiseError = errorText(e);
        } finally {
            this.raising = false;
        }
    }

    startOver() {
        this.selected = new Set();
        this.compareTexts = {};
        this.raiseEdits = {};
        this.title = '';
        this.description = '';
        this.hotfix = false;
        this.hotfixReason = '';
        this.manualSteps = [];
        this.manualOnly = false;
        this.accessState = undefined;
        this.profileAccess = [];
        this.keepState = undefined;
        this.removeOnPurpose = [];
        this.keepCounts = { kept: 0, removed: 0 };
        this.flowPicks = {};
        this.flowInfo = {};
        this.raisedId = undefined;
        this.step = 'source';
    }
}
