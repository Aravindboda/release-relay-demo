/**
 * @description Tests for files edited before raising (build 65): RlyRaiseEdits, the edits part of RlyRaiseService and
 * the edits file RlyProfileAccessFile commits with the components. Route DEV1 -> SIT -> PROD (RlyReleaseTestData.route);
 * every org and Git call is answered by RlyFlowScenario. Every test runs as an active System Administrator through
 * System.runAs; records are inserted before Test.startTest and callouts come after it.
 */
@IsTest
private class RlyRaiseEditsTest {

    private static RlyRaiseEdits.Edit edit(String path, String content) {
        RlyRaiseEdits.Edit e = new RlyRaiseEdits.Edit();
        e.path = path;
        e.content = content;
        return e;
    }

    private static String refused(List<RlyRaiseEdits.Edit> edits) {
        try {
            RlyRaiseEdits.checked(edits);
        } catch (RlyReleaseException e) {
            return e.getMessage();
        }
        return null;
    }

    @IsTest
    static void raiseSavesTheEditsAndHistorySaysWhoEditedWhat() {
        System.runAs(RlyTestData.admin()) {
            RLY_Org__c dev = RlyReleaseTestData.route();
            RlyOrgSession.testToken = RlyTestData.TOKEN;
            Test.setMock(HttpCalloutMock.class, new RlyFlowScenario().build());
            RlyRaiseService.RaiseRequest req = new RlyRaiseService.RaiseRequest();
            req.sourceOrgId = dev.Id;
            req.title = 'FX currency';
            req.items = new List<RlyRaiseService.Item>{ RlyReleaseTestData.item('ApexClass', 'AccountService'),
                RlyReleaseTestData.item('ApexClass', 'AccountServiceTest') };
            req.testClasses = new List<String>{ 'AccountServiceTest' };
            req.edits = new List<RlyRaiseEdits.Edit>{ edit(' classes/AccountService.cls ', 'public with sharing class AccountService {}') };
            Test.startTest();
            Id relId = RlyReleasesController.raiseRelease(JSON.serialize(req));
            Test.stopTest();
            List<RlyRaiseEdits.Edit> saved = RlyRaiseEdits.fromField(RlyReleaseStore.raiseEdits(relId));
            System.assertEquals(1, saved.size(), 'The edit is saved with the release');
            System.assertEquals('classes/AccountService.cls', saved[0].path, 'Its path, trimmed');
            List<RLY_Release_Event__c> events = [SELECT Detail__c FROM RLY_Release_Event__c
                WHERE Release__c = :relId AND Event_Type__c = :RlyFileEdit.EVENT];
            System.assertEquals(1, events.size(), 'History has one edit event');
            System.assert(events[0].Detail__c.startsWith('Edited before raising by ') && events[0].Detail__c.endsWith('classes/AccountService.cls'),
                'Who edited which file: ' + events[0].Detail__c);
        }
    }

    @IsTest
    static void theEditsGoToGitBesideTheComponents() {
        System.runAs(RlyTestData.admin()) {
            RLY_Release__c rel = RlyReleaseTestData.release('Retrieving', null);
            System.assertEquals(null, RlyRaiseEdits.fileFor(rel, 'feature/x'), 'No file while nothing was edited');
            update new RLY_Release__c(Id = rel.Id, Raise_Edits__c = RlyRaiseEdits.toField(RlyRaiseEdits.checked(
                new List<RlyRaiseEdits.Edit>{ edit('lwc/hello/hello.js', 'export default class Hello {}') })));
            RlyGitFile f = RlyRaiseEdits.fileFor(rel, 'feature/x');
            String body = EncodingUtil.base64Decode(f.base64Content).toString();
            System.assertEquals('.relay-inbox/' + rel.Name + '-edits.json', f.path, 'The inbox file beside the zip');
            System.assert(body.contains('"files"') && body.contains('lwc/hello/hello.js') && body.contains('export default class Hello'), body);
        }
    }

    @IsTest
    static void unsafeOrUnsuitableEditsAreRefused() {
        System.runAs(RlyTestData.admin()) {
            System.assertEquals(0, RlyRaiseEdits.checked(null).size(), 'No edits sent');
            System.assertEquals(null, RlyRaiseEdits.toField(new List<RlyRaiseEdits.Edit>()), 'No edits: the field stays empty');
            System.assertEquals(0, RlyRaiseEdits.fromField('not json').size(), 'An unreadable value reads as none');
            System.assertEquals(null, RlyRaiseEdits.logText(null), 'Nothing to log');
            System.assert(refused(new List<RlyRaiseEdits.Edit>{ edit('../secrets.txt', 'x') }).contains('not a file path'), 'No ..');
            System.assert(refused(new List<RlyRaiseEdits.Edit>{ edit('/classes/A.cls', 'x') }).contains('not a file path'), 'No leading slash');
            System.assert(refused(new List<RlyRaiseEdits.Edit>{ edit('classes\\A.cls', 'x') }).contains('not a file path'), 'No backslash');
            System.assert(refused(new List<RlyRaiseEdits.Edit>{ edit('staticresources/logo.png', 'x') }).contains('Only text files'), 'Text only');
            System.assert(refused(new List<RlyRaiseEdits.Edit>{ edit('classes/A.cls', null) }).contains('has no text'), 'Needs text');
            System.assert(refused(new List<RlyRaiseEdits.Edit>{ edit('classes/A.cls', 'a'), edit('classes/A.cls', 'b') }).contains('twice'),
                'One edit per file');
            List<RlyRaiseEdits.Edit> many = new List<RlyRaiseEdits.Edit>();
            for (Integer n = 0; n <= RlyRaiseEdits.MAX_FILES; n++) {
                many.add(edit('classes/C' + n + '.cls', 'x'));
            }
            System.assert(refused(many).contains(String.valueOf(RlyRaiseEdits.MAX_FILES)), 'Too many files');
            System.assert(refused(new List<RlyRaiseEdits.Edit>{ edit('classes/Big.cls', 'x'.repeat(RlyRaiseEdits.MAX_FIELD)) })
                .contains('too long'), 'Too much text');
        }
    }
}
