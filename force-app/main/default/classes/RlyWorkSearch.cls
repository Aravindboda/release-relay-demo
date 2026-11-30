/**
 * @description Build 66 (board "Release Relay build 66", 3): Find in your tracker on New Release. One search per press
 * (never while typing), in each active tracker that can be searched, through its Named Credential:
 *   Jira          GET /rest/api/2/issue/picker?query=<words> (keys and summaries; Cloud and Data Center)
 *   Azure_Boards  POST /_apis/wit/wiql (ids, newest change first), then GET /_apis/wit/workitems?ids=… (title, state)
 *   ServiceNow    GET /api/now/table/<table>?sysparm_query=numberLIKE<words>^ORshort_descriptionLIKE<words>
 * A tracker that can't be read is named in problems; the others still answer. Nothing is saved. The calls are
 * RlyWorkSearchCalls'.
 */
public with sharing class RlyWorkSearch {

    /** @description The most tickets one tracker returns. */
    public static final Integer MAX_RESULTS = 10;

    private static final Integer MAX_TRACKERS = 3;
    private static final Integer MIN_WORDS = 2;
    private static final Integer MAX_WORDS = 100;
    private static final Set<String> SEARCHABLE = new Set<String>{ 'Jira', 'Azure_Boards', 'ServiceNow' };

    /** @description One ticket the tracker found. */
    public class Found {
        /** @description Its number, for example DEMO-104. */
        @AuraEnabled public String ticket;
        /** @description Its title or summary. */
        @AuraEnabled public String title;
        /** @description Its state, when the tracker says. */
        @AuraEnabled public String state;
        /** @description The tracker's name. */
        @AuraEnabled public String tracker;
    }

    /** @description What one search found. */
    public class Result {
        /** @description The tickets, each tracker's in its own order. */
        @AuraEnabled public List<Found> tickets = new List<Found>();
        /** @description A line per tracker that couldn't be searched. */
        @AuraEnabled public List<String> problems = new List<String>();
        /** @description The trackers searched, for the page. */
        @AuraEnabled public String searched;
    }

    /**
     * @description The trackers Find searches, in words (for the button), or null when none can be searched.
     * @return for example "Jira", or "Jira, ServiceNow"
     */
    public static String searchLabel() {
        List<String> names = new List<String>();
        for (RLY_Work_Tracker__c t : searchable()) {
            names.add(RlyWorkRouting.kindLabel(t.Type__c));
        }
        return names.isEmpty() ? null : String.join(new List<String>(new Set<String>(names)), ', ');
    }

    /**
     * @description Searches each searchable tracker for the words: a ticket number or words from its title.
     * @param words what the person typed
     * @return the tickets found, and the trackers that couldn't be searched
     */
    public static Result find(String words) {
        String w = cleaned(words);
        if (w.length() < MIN_WORDS) {
            throw new RlyReleaseException('Type at least ' + MIN_WORDS + ' characters to search.');
        }
        Result r = new Result();
        List<String> names = new List<String>();
        for (RLY_Work_Tracker__c t : searchable()) {
            names.add(t.Name);
            try {
                r.tickets.addAll(findIn(t, w));
            } catch (Exception e) {
                r.problems.add(t.Name + ' couldn\'t be searched: ' + e.getMessage().left(200));
            }
        }
        if (names.isEmpty()) {
            throw new RlyReleaseException('No connected tracker can be searched. Type the ticket number instead.');
        }
        r.searched = String.join(names, ', ');
        return r;
    }

    // The active trackers with a sign-in that Find can search, in routing order, at most MAX_TRACKERS.
    private static List<RLY_Work_Tracker__c> searchable() {
        List<RLY_Work_Tracker__c> out = new List<RLY_Work_Tracker__c>();
        for (RLY_Work_Tracker__c t : RlyWorkRouting.active()) {
            if (out.size() < MAX_TRACKERS && SEARCHABLE.contains(t.Type__c) && String.isNotBlank(t.Named_Credential__c)) {
                out.add(t);
            }
        }
        return out;
    }

    // The words, trimmed and cut, without quotes, backslashes or control characters (they go into each tracker's query).
    private static String cleaned(String words) {
        String w = words == null ? '' : words.replaceAll('["\'\\\\\\x00-\\x1f^]', ' ').normalizeSpace();
        return w.left(MAX_WORDS);
    }

    // The tracker's tickets for the words, each named with the tracker.
    private static List<Found> findIn(RLY_Work_Tracker__c t, String w) {
        List<Found> found = t.Type__c == 'Jira' ? RlyWorkSearchCalls.jira(t, w)
            : (t.Type__c == 'Azure_Boards' ? RlyWorkSearchCalls.azure(t, w) : RlyWorkSearchCalls.serviceNow(t, w));
        for (Found f : found) {
            f.tracker = t.Name;
        }
        return found;
    }
}
