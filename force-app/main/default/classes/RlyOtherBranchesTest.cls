/**
 * @description Tests for Other branches (build 65): RlyOtherBranches, RlyRunMonitorController.readOtherBranches, the
 * branch and open request reads of RlyGitBranches (GitHub and GitLab), RlyRunMonitorQueries.releaseBranches and the
 * refusal for providers without them. Route DEV1 -> SIT -> PROD with a GitHub connection (RlyReleaseTestData.route).
 * Every Git call is answered by RlyHttpMock. Every test runs as an active System Administrator through System.runAs;
 * records are inserted before Test.startTest and callouts come after it.
 */
@IsTest
private class RlyOtherBranchesTest {

    @TestSetup
    static void setup() {
        RlyTestData.assignPermissionSet('RLY_Admin');
    }

    private static Map<String, Object> ghBranch(String name, String sha) {
        return new Map<String, Object>{ 'name' => name, 'commit' => new Map<String, Object>{ 'sha' => sha } };
    }

    private static String ghCommit(String author, String isoDate) {
        return JSON.serialize(new Map<String, Object>{ 'commit' => new Map<String, Object>{
            'author' => new Map<String, Object>{ 'name' => author, 'date' => isoDate } } });
    }

    // A GitLab branch whose last commit Mark T. made.
    private static Map<String, Object> glBranch(String name, String isoDate, Boolean merged) {
        return new Map<String, Object>{ 'name' => name, 'merged' => merged, 'web_url' => 'https://gitlab.com/acme/salesforce/-/tree/' + name,
            'commit' => new Map<String, Object>{ 'id' => 'c-' + name, 'committed_date' => isoDate, 'author_name' => 'Mark T.' } };
    }

    private static Map<String, RlyOtherBranches.Row> byName(RlyOtherBranches.View v) {
        Map<String, RlyOtherBranches.Row> out = new Map<String, RlyOtherBranches.Row>();
        for (RlyOtherBranches.Row r : v.rows) {
            out.put(r.name, r);
        }
        return out;
    }

    @IsTest
    static void gitHubListsOnlyBranchesNoReleaseIsBehindNewestFirst() {
        System.runAs(RlyTestData.admin()) {
            RlyReleaseTestData.route();
            RlyReleaseTestData.withTickets('Deployed', 'SIT', new List<String>{ 'DEMO-1' }); // its branch is feature/region
            Test.startTest();
            RlyHttpMock mock = new RlyHttpMock()
                .match('GET', '/branches?per_page').reply(200, JSON.serialize(new List<Object>{
                    ghBranch('main', 'm'), ghBranch('dev1', 'd'), ghBranch('sit', 's'), ghBranch('prod', 'p'),
                    ghBranch('feature/region', 'r1'), ghBranch('promote/rel-00076', 'r2'), ghBranch('release-relay-results', 'x'),
                    ghBranch('relay/pipeline-files-v37', 'y'), ghBranch('old-fix', 'o1'), ghBranch('vendor2/case-routing', 'v1') }))
                .match('GET', '/commits/o1').reply(200, ghCommit('Mark T.', '2026-11-01T10:00:00Z'))
                .match('GET', '/commits/v1').reply(200, ghCommit('Priya N.', '2026-11-30T12:58:00Z'))
                .match('GET', '/pulls?state=open').reply(200, JSON.serialize(new List<Object>{ new Map<String, Object>{
                    'number' => 8, 'html_url' => 'https://github.com/acme/release/pull/8',
                    'head' => new Map<String, Object>{ 'ref' => 'vendor2/case-routing' }, 'base' => new Map<String, Object>{ 'ref' => 'sit' } } }));
            Test.setMock(HttpCalloutMock.class, mock);
            RlyOtherBranches.View v = RlyRunMonitorController.readOtherBranches('acme/release');
            Test.stopTest();
            System.assertEquals(null, v.error, 'Read without an error');
            System.assertEquals('GitHub', v.provider, 'The provider is named');
            System.assertEquals(2, v.rows.size(), 'Only the two branches no release is behind');
            System.assertEquals('vendor2/case-routing', v.rows[0].name, 'Newest commit first');
            System.assertEquals('Priya N.', v.rows[0].author, 'Its last commit\'s author');
            System.assertEquals(8, v.rows[0].requestNumber, 'Its open pull request');
            System.assertEquals('sit', v.rows[0].requestTarget, 'Into sit');
            System.assertEquals(null, v.rows[1].requestNumber, 'old-fix has no open request');
            System.assertEquals(null, v.rows[1].merged, 'GitHub doesn\'t say whether a branch is merged');
            System.assert(v.rows[0].url.endsWith('vendor2/case-routing'), 'A link to the branch');
            System.assertEquals(4, v.routeCount, 'The pipeline branch and the three route branches are left out');
            System.assertEquals(2, v.releaseCount, 'A release\'s branch and a release-named branch are left out');
            System.assertEquals(2, v.ownCount, 'Release Relay\'s own branches are left out');
            System.assert(!v.truncated, 'Every branch was read');
        }
    }

    @IsTest
    static void gitLabSaysWhoWhenAndWhetherMergedInTwoCalls() {
        System.runAs(RlyTestData.admin()) {
            RlyReleaseTestData.route();
            insert new RLY_Git_Connection__c(Provider__c = 'GitLab', Repository__c = 'acme/salesforce', Named_Credential__c = 'RLY_GitLab',
                Pipeline__c = '.gitlab-ci.yml', Pipeline_Branch__c = 'main', Source_Path__c = 'force-app/main/default', Status__c = 'Connected');
            RlyReleaseStore.forgetGit();
            RlyGitConnections.forget();
            Test.startTest();
            RlyHttpMock mock = new RlyHttpMock()
                .match('GET', '/repository/branches?per_page').reply(200, JSON.serialize(new List<Object>{
                    glBranch('main', '2026-11-21T19:20:51.000+00:00', false),
                    glBranch('uat', '2026-10-30T09:00:00.000+00:00', true),
                    glBranch('hotfix/invoice-rounding', '2026-11-28T08:00:00.000+00:00', false) }))
                .match('GET', '/merge_requests?state=opened').reply(200, JSON.serialize(new List<Object>{ new Map<String, Object>{
                    'iid' => 9, 'web_url' => 'https://gitlab.com/acme/salesforce/-/merge_requests/9',
                    'source_branch' => 'hotfix/invoice-rounding', 'target_branch' => 'prod' } }));
            Test.setMock(HttpCalloutMock.class, mock);
            RlyOtherBranches.View v = RlyRunMonitorController.readOtherBranches('acme/salesforce');
            Test.stopTest();
            System.assertEquals('GitLab', v.provider, 'GitLab');
            Map<String, RlyOtherBranches.Row> rows = byName(v);
            System.assertEquals(2, v.rows.size(), 'main is the pipeline branch');
            System.assertEquals('hotfix/invoice-rounding', v.rows[0].name, 'Newest first');
            System.assertEquals(9, rows.get('hotfix/invoice-rounding').requestNumber, 'Its open merge request');
            System.assertEquals(true, rows.get('uat').merged, 'GitLab says uat is merged');
            System.assertEquals(false, rows.get('hotfix/invoice-rounding').merged, 'and the hotfix isn\'t');
            System.assertEquals('Mark T.', rows.get('hotfix/invoice-rounding').author, 'Who');
            System.assertNotEquals(null, rows.get('uat').committedOn, 'When');
            System.assertEquals(2, mock.calls.size(), 'Two calls: the branches and the open merge requests');
        }
    }

    @IsTest
    static void gitTroubleIsShownNotThrown() {
        System.runAs(RlyTestData.admin()) {
            RlyReleaseTestData.route();
            Test.startTest();
            Test.setMock(HttpCalloutMock.class, new RlyHttpMock().match('GET', '/branches?per_page').reply(401, '{"message":"Bad credentials"}'));
            RlyOtherBranches.View v = RlyRunMonitorController.readOtherBranches(null);
            Test.stopTest();
            System.assertNotEquals(null, v.error, 'The page says why Git couldn\'t be read');
            System.assert(v.rows.isEmpty(), 'Nothing listed');
            System.assertEquals('acme/release', v.repository, 'Blank: the active connection\'s repository');
        }
    }

    @IsTest
    static void aProviderWithoutBranchListingSaysSo() {
        System.runAs(RlyTestData.admin()) {
            RlyReleaseTestData.route();
            insert new RLY_Git_Connection__c(Provider__c = 'Bitbucket', Repository__c = 'acme/bb', Named_Credential__c = 'RLY_Bitbucket',
                Pipeline__c = 'bitbucket-pipelines.yml', Pipeline_Branch__c = 'main', Source_Path__c = 'force-app/main/default', Status__c = 'Connected');
            RlyReleaseStore.forgetGit();
            RlyGitConnections.forget();
            Test.startTest();
            RlyOtherBranches.View v = RlyRunMonitorController.readOtherBranches('acme/bb');
            Test.stopTest();
            System.assert(v.error != null && v.error.contains('isn\'t available for Bitbucket'), 'Bitbucket can\'t list branches yet: ' + v.error);
        }
    }

    @IsTest
    static void anUnknownRepositoryIsRefused() {
        System.runAs(RlyTestData.admin()) {
            RlyReleaseTestData.route();
            String refused = null;
            try {
                RlyRunMonitorController.readOtherBranches('nobody/nothing');
            } catch (AuraHandledException e) {
                refused = e.getMessage();
            }
            System.assertNotEquals(null, refused, 'No connection for that repository');
        }
    }
}
