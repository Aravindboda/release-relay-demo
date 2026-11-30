/**
 * @description Tests for Find in your tracker (build 66): RlyWorkSearch through RlyWorkItemsController.findTickets and
 * settings().searchLabel. Jira, Azure Boards and ServiceNow answer through RlyHttpMock; a tracker that refuses is named
 * while the others still answer; too few characters and no searchable tracker are refused. Nothing depends on org data.
 * Each test runs as an active System Administrator through System.runAs; records are inserted before Test.startTest.
 */
@IsTest
private class RlyWorkSearchTest {

    @TestSetup
    static void setup() {
        RlyTestData.assignPermissionSet('RLY_Admin');
    }

    // An active tracker of this kind with its own Named Credential, saved; the trackers are read again.
    private static void tracker(String kind, Integer position) {
        insert new RLY_Work_Tracker__c(Name = kind + ' tickets', Type__c = kind, Named_Credential__c = kind + '_NC',
            Ticket_Pattern__c = '[A-Z][A-Z0-9]+-\\d+ CHG\\d{7} \\d+', Active__c = true, Sort_Order__c = position);
        RlyWorkStore.forgetTrackers();
    }

    private static String refused(String words) {
        try {
            RlyWorkItemsController.findTickets(words);
        } catch (AuraHandledException e) {
            return e.getMessage();
        }
        return null;
    }

    @IsTest
    static void jiraFindsByWordsAndKeepsEachKeyOnce() {
        System.runAs(RlyTestData.admin()) {
            tracker('Jira', 1);
            Test.startTest();
            RlyHttpMock mock = new RlyHttpMock().match('GET', '/rest/api/2/issue/picker').reply(200, JSON.serialize(new Map<String, Object>{
                'sections' => new List<Object>{
                    new Map<String, Object>{ 'issues' => new List<Object>{
                        new Map<String, Object>{ 'key' => 'DEMO-104', 'summaryText' => 'Invoice rounding' },
                        new Map<String, Object>{ 'key' => 'DEMO-097', 'summaryText' => 'Invoice PDF logo' } } },
                    new Map<String, Object>{ 'issues' => new List<Object>{
                        new Map<String, Object>{ 'key' => 'DEMO-104', 'summaryText' => 'Invoice rounding' } } } } }));
            Test.setMock(HttpCalloutMock.class, mock);
            RlyWorkSearch.Result r = RlyWorkItemsController.findTickets('  invoice ');
            Test.stopTest();
            System.assertEquals(2, r.tickets.size(), 'Each key once');
            System.assertEquals('DEMO-104', r.tickets[0].ticket, 'In Jira\'s order');
            System.assertEquals('Invoice rounding', r.tickets[0].title, 'With its summary');
            System.assertEquals('Jira tickets', r.tickets[0].tracker, 'And its tracker');
            System.assert(mock.calls[0].contains('query=invoice'), 'The words, trimmed: ' + mock.calls[0]);
            System.assert(mock.calls[0].startsWith('GET callout:Jira_NC/'), 'Through the tracker\'s Named Credential');
        }
    }

    @IsTest
    static void azureAndServiceNowAnswerTogetherAndARefusalIsNamed() {
        System.runAs(RlyTestData.admin()) {
            tracker('Azure_Boards', 1);
            tracker('ServiceNow', 2);
            tracker('Jira', 3);
            Test.startTest();
            RlyHttpMock mock = new RlyHttpMock()
                .match('POST', '/_apis/wit/wiql').reply(200, '{"workItems":[{"id":42},{"id":7}]}')
                .match('GET', '/_apis/wit/workitems?ids=42,7').reply(200, JSON.serialize(new Map<String, Object>{ 'value' => new List<Object>{
                    new Map<String, Object>{ 'id' => 42, 'fields' => new Map<String, Object>{ 'System.Title' => 'Invoice email', 'System.State' => 'Active' } } } }))
                .match('GET', '/api/now/table/change_request').reply(200, '{"result":[{"number":"CHG0012345","short_description":"Invoice change","state":"Scheduled"}]}')
                .match('GET', '/rest/api/2/issue/picker').reply(401, '{"errorMessages":["Unauthorized"]}');
            Test.setMock(HttpCalloutMock.class, mock);
            RlyWorkSearch.Result r = RlyWorkItemsController.findTickets('invoice');
            Test.stopTest();
            System.assertEquals(2, r.tickets.size(), 'Azure Boards and ServiceNow answered');
            System.assertEquals('42', r.tickets[0].ticket, 'The Azure work item');
            System.assertEquals('Active', r.tickets[0].state, 'With its state');
            System.assertEquals('CHG0012345', r.tickets[1].ticket, 'The ServiceNow change');
            System.assertEquals(1, r.problems.size(), 'Jira refused');
            System.assert(r.problems[0].startsWith('Jira tickets') && r.problems[0].contains('401'), 'Named with its answer: ' + r.problems[0]);
            System.assertEquals('Azure_Boards tickets, ServiceNow tickets, Jira tickets', r.searched, 'The trackers searched, in routing order');
            String wiql = mock.bodyFor('/_apis/wit/wiql');
            System.assert(wiql.contains('[System.Title] CONTAINS \'invoice\''), 'Azure searches titles: ' + wiql);
        }
    }

    @IsTest
    static void aNumberSearchesAzureByIdAndQuotesAreDropped() {
        System.runAs(RlyTestData.admin()) {
            tracker('Azure_Boards', 1);
            Test.startTest();
            RlyHttpMock mock = new RlyHttpMock().match('POST', '/_apis/wit/wiql').reply(200, '{"workItems":[]}');
            Test.setMock(HttpCalloutMock.class, mock);
            RlyWorkSearch.Result byId = RlyWorkItemsController.findTickets('42');
            String first = mock.bodyFor('/_apis/wit/wiql');
            RlyWorkItemsController.findTickets('it\'s "odd"');
            String second = mock.bodyFor('/_apis/wit/wiql');
            Test.stopTest();
            System.assertEquals(0, byId.tickets.size(), 'Nothing found');
            System.assert(first.contains('[System.Id] = 42'), 'By id: ' + first);
            System.assert(second.contains('CONTAINS \'it s odd\''), 'Quotes never reach the query: ' + second);
            System.assertEquals(2, mock.calls.size(), 'One call per search when nothing is found');
        }
    }

    @IsTest
    static void tooShortOrNothingToSearchIsRefusedAndTheButtonKnows() {
        System.runAs(RlyTestData.admin()) {
            System.assertEquals(null, RlyWorkItemsController.settings().searchLabel, 'No tracker: no Find button');
            System.assert(refused('invoice').contains('No connected tracker'), 'Nothing to search');
            insert new RLY_Work_Tracker__c(Name = 'Untracked', Type__c = 'None', Active__c = true, Sort_Order__c = 1);
            RlyWorkStore.forgetTrackers();
            System.assertEquals(null, RlyWorkItemsController.settings().searchLabel, 'A tracker without an integration can\'t be searched');
            tracker('Jira', 2);
            System.assertEquals('Jira', RlyWorkItemsController.settings().searchLabel, 'Find in Jira');
            System.assert(refused(' a ').contains('at least 2'), 'Too short');
        }
    }
}
