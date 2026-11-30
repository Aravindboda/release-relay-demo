import { LightningElement, api } from 'lwc';
import settings from '@salesforce/apex/RlyWorkItemsController.settings';
import findTickets from '@salesforce/apex/RlyWorkItemsController.findTickets';
import { routeTicket } from 'c/rlyWorkRoute';
import { errorText } from 'c/rlyShared';

/**
 * Ticket entry (build 40): chips for the tickets, a box to add one (Enter or comma), each ticket matched to its tracker
 * as you add it (build 47: the first active tracker whose pattern matches; the chip names it), the hub checks again on
 * save. Fires "change" with detail { value: [tickets] }.
 * Build 66 (board "Release Relay build 66", 3): required shows from the start (a red *), Add and the hint say several
 * can be added, and Find in <tracker> searches the connected trackers for the words typed (one search per press) and
 * lists what they found to pick from. Fires "ready" with detail { required } once the settings are read.
 */
export default class RlyTicketInput extends LightningElement {
    @api label = 'Work items';
    @api disabled = false;
    /** Tickets already saved (Add tickets on a release): not matched again. */
    @api knownTickets = [];
    _value = [];
    text = '';
    problem;
    config;
    /** Build 66: Find in your tracker. */
    finding = false;
    found;
    findProblem;

    @api
    get value() { return this._value; }
    set value(v) { this._value = Array.isArray(v) ? [...v] : []; }

    connectedCallback() {
        settings()
            .then((s) => { this.config = s; })
            .catch(() => { this.config = undefined; })
            .finally(() => {
                this.dispatchEvent(new CustomEvent('ready', { detail: { required: this.required } }));
            });
    }

    get required() { return !!this.config && this.config.required; }
    /** Build 66: "(optional)" only once the settings say so, never before they are read. */
    get labelText() { return this.label + (this.config && !this.required ? ' (optional)' : ''); }
    get hint() { return 'PROJ-123, CHG0012345'; }
    get help() {
        const several = ' Add as many as the release delivers: press Enter or Add after each, or type several with commas.';
        if (this.required) {
            return 'Required: add at least one.' + several;
        }
        return 'The tickets this release delivers. Promotions carry them on; ' + (this.config ? this.config.trackerLabel : 'Release Relay') + ' shows where each one is.' + several;
    }
    get trackers() { return this.config && this.config.trackers ? this.config.trackers : []; }
    get chips() {
        return this._value.map((t) => {
            const r = routeTicket(this.trackers, t);
            return { key: t, label: t, tracker: r.tracker ? r.tracker.name : undefined };
        });
    }

    handleText(event) { this.text = event.target.value; }

    handleKey(event) {
        if (event.key === 'Enter' || event.key === ',') {
            event.preventDefault();
            this.add();
        } else if (event.key === 'Backspace' && !this.text && this._value.length) {
            this.remove({ currentTarget: { dataset: { key: this._value[this._value.length - 1] } } });
        }
    }

    add() {
        const parts = (this.text || '').split(/[\s,;]+/).map((p) => p.trim().toUpperCase()).filter((p) => p);
        this.problem = undefined;
        const next = [...this._value];
        for (const p of parts) {
            const problem = this.problemOf(p);
            if (problem) {
                this.problem = problem;
                return;
            }
            if (!next.includes(p)) {
                next.push(p);
            }
        }
        this.text = '';
        this.setValue(next);
    }

    /** Why a ticket can't be added, or undefined. */
    problemOf(ticket) {
        if (!/^[A-Za-z0-9][A-Za-z0-9#._:/-]{0,79}$/.test(ticket)) {
            return '"' + ticket + '" isn’t a ticket number.';
        }
        if ((this.knownTickets || []).includes(ticket)) {
            return undefined;
        }
        const r = routeTicket(this.trackers, ticket);
        return r.ok ? undefined : r.problem;
    }

    get addDisabled() { return this.disabled || !(this.text || '').trim(); }

    // ---------- Find in your tracker (build 66) ----------

    get canFind() { return !!(this.config && this.config.searchLabel); }
    get findLabel() { return this.finding ? 'Finding…' : 'Find in ' + this.config.searchLabel; }
    get findDisabled() { return this.disabled || this.finding || (this.text || '').trim().length < 2; }
    get hasFound() { return !!this.found; }
    get foundRows() {
        return ((this.found && this.found.tickets) || []).map((t) => {
            const added = this._value.includes(t.ticket);
            return { ...t, key: t.tracker + '|' + t.ticket, added, label: added ? t.ticket + ' is on the release' : 'Add ' + t.ticket };
        });
    }
    get foundCount() { return this.foundRows.length; }
    get foundTitle() {
        const n = this.foundCount;
        return (n === 0 ? 'No tickets' : n + (n === 1 ? ' ticket' : ' tickets')) + ' in ' + ((this.found && this.found.searched) || 'the tracker') + ' match "' + this.found.words + '"';
    }
    get foundProblems() { return (this.found && this.found.problems) || []; }

    /** Keeps the cursor in the box when Add or Find is pressed (the box adds what it holds when it loses focus). */
    keepFocus(event) { event.preventDefault(); }

    async find() {
        const words = (this.text || '').trim();
        this.finding = true;
        this.findProblem = undefined;
        this.problem = undefined;
        try {
            const r = await findTickets({ words });
            this.found = { ...r, words };
        } catch (e) {
            this.found = undefined;
            this.findProblem = errorText(e);
        } finally {
            this.finding = false;
        }
    }

    /** Adds a ticket the tracker found (checked like a typed one) and closes the list. */
    pickFound(event) {
        const ticket = event.currentTarget.dataset.ticket;
        const problem = this.problemOf(ticket);
        if (problem) {
            this.problem = problem;
            return;
        }
        if (!this._value.includes(ticket)) {
            this.setValue([...this._value, ticket]);
        }
        this.text = '';
        this.found = undefined;
    }

    closeFound() { this.found = undefined; }

    remove(event) {
        const key = event.currentTarget.dataset.key;
        this.setValue(this._value.filter((t) => t !== key));
    }

    setValue(next) {
        this._value = next;
        this.dispatchEvent(new CustomEvent('change', { detail: { value: [...next] } }));
    }
}
