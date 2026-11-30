/**
 * @description Build 66: the tracker calls behind Find in your tracker (RlyWorkSearch), through each tracker's Named
 * Credential. A refusal is thrown with its status; RlyWorkSearch names the tracker and carries on with the others.
 */
public with sharing class RlyWorkSearchCalls {

    private static final Integer TIMEOUT_MS = 10000;
    private static final String UTF8 = 'UTF-8';

    /**
     * @description Jira: GET /rest/api/2/issue/picker (keys and summaries), each key once.
     * @param t the tracker
     * @param w the cleaned words
     * @return the tickets found (the tracker's name is set by RlyWorkSearch)
     */
    public static List<RlyWorkSearch.Found> jira(RLY_Work_Tracker__c t, String w) {
        Map<String, Object> body = RlySyncParse.asMap(read(request(t, 'GET', '/rest/api/2/issue/picker?showSubTasks=true&query=' + enc(w))));
        List<RlyWorkSearch.Found> out = new List<RlyWorkSearch.Found>();
        Set<String> seen = new Set<String>();
        for (Object section : RlySyncParse.asList(body.get('sections'))) {
            for (Object issue : RlySyncParse.asList(RlySyncParse.asMap(section).get('issues'))) {
                Map<String, Object> m = RlySyncParse.asMap(issue);
                String key = RlySyncParse.text(m.get('key'));
                if (key != null && out.size() < RlyWorkSearch.MAX_RESULTS && seen.add(key)) {
                    out.add(found(key, RlySyncParse.text(m.get('summaryText')), null));
                }
            }
        }
        return out;
    }

    /**
     * @description Azure Boards: POST /_apis/wit/wiql (by id for a number, else by title), then the items' titles and states.
     * @param t the tracker
     * @param w the cleaned words
     * @return the tickets found (the tracker's name is set by RlyWorkSearch)
     */
    public static List<RlyWorkSearch.Found> azure(RLY_Work_Tracker__c t, String w) {
        String condition = w.isNumeric() ? '[System.Id] = ' + w : '[System.Title] CONTAINS \'' + w + '\'';
        HttpRequest wiql = request(t, 'POST', '/_apis/wit/wiql?$top=' + RlyWorkSearch.MAX_RESULTS + '&api-version=7.0');
        wiql.setHeader('Content-Type', 'application/json');
        wiql.setBody(JSON.serialize(new Map<String, Object>{
            'query' => 'SELECT [System.Id] FROM WorkItems WHERE ' + condition + ' ORDER BY [System.ChangedDate] DESC' }));
        List<String> ids = new List<String>();
        for (Object row : RlySyncParse.asList(RlySyncParse.asMap(read(wiql)).get('workItems'))) {
            ids.add(String.valueOf(RlySyncParse.asMap(row).get('id')));
        }
        List<RlyWorkSearch.Found> out = new List<RlyWorkSearch.Found>();
        if (ids.isEmpty()) {
            return out;
        }
        Map<String, Object> items = RlySyncParse.asMap(read(request(t, 'GET', '/_apis/wit/workitems?ids=' + String.join(ids, ',')
            + '&fields=System.Title,System.State&api-version=7.0')));
        for (Object item : RlySyncParse.asList(items.get('value'))) {
            Map<String, Object> fields = RlySyncParse.asMap(RlySyncParse.asMap(item).get('fields'));
            out.add(found(String.valueOf(RlySyncParse.asMap(item).get('id')), RlySyncParse.text(fields.get('System.Title')),
                RlySyncParse.text(fields.get('System.State'))));
        }
        return out;
    }

    /**
     * @description ServiceNow: the tracker's table by number or short description, newest change first.
     * @param t the tracker
     * @param w the cleaned words
     * @return the tickets found (the tracker's name is set by RlyWorkSearch)
     */
    public static List<RlyWorkSearch.Found> serviceNow(RLY_Work_Tracker__c t, String w) {
        String table = String.isBlank(t.ServiceNow_Table__c) ? 'change_request' : t.ServiceNow_Table__c.trim();
        String query = 'numberLIKE' + w + '^ORshort_descriptionLIKE' + w + '^ORDERBYDESCsys_updated_on';
        Map<String, Object> body = RlySyncParse.asMap(read(request(t, 'GET', '/api/now/table/' + enc(table) + '?sysparm_query=' + enc(query)
            + '&sysparm_fields=number,short_description,state&sysparm_display_value=true&sysparm_limit=' + RlyWorkSearch.MAX_RESULTS)));
        List<RlyWorkSearch.Found> out = new List<RlyWorkSearch.Found>();
        for (Object row : RlySyncParse.asList(body.get('result'))) {
            Map<String, Object> m = RlySyncParse.asMap(row);
            out.add(found(RlySyncParse.text(m.get('number')), RlySyncParse.text(m.get('short_description')),
                RlySyncParse.text(m.get('state'))));
        }
        return out;
    }

    private static RlyWorkSearch.Found found(String ticket, String title, String state) {
        RlyWorkSearch.Found f = new RlyWorkSearch.Found();
        f.ticket = ticket?.toUpperCase();
        f.title = title?.left(255);
        f.state = state;
        return f;
    }

    private static HttpRequest request(RLY_Work_Tracker__c t, String method, String path) {
        HttpRequest req = new HttpRequest();
        req.setEndpoint('callout:' + t.Named_Credential__c.trim() + path);
        req.setMethod(method);
        req.setHeader('Accept', 'application/json');
        req.setTimeout(TIMEOUT_MS);
        return req;
    }

    // The answer's JSON; a refusal is thrown with its status (the page shows it per tracker).
    private static Object read(HttpRequest req) {
        HttpResponse res = new Http().send(req);
        Integer code = res.getStatusCode();
        if (code < 200 || code >= 300) {
            throw new RlyReleaseException('the tracker answered ' + code + '. Check its sign-in on the Work items settings.');
        }
        return JSON.deserializeUntyped(res.getBody());
    }

    private static String enc(String value) {
        return EncodingUtil.urlEncode(value, UTF8);
    }
}
