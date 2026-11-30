/**
 * @description Data access for the release flow. Releases, their items, the registered orgs and the Git connection
 * are shared hub records: the flow reads and updates them on behalf of every Release Relay user (a developer's
 * page moves a release along; an approver approves someone else's release). That access runs in system mode,
 * in the private inner without sharing class, and only the flow's own fields are written.
 */
public with sharing class RlyReleaseStore {

    // Saved only when the release carries them: an add to an open release changes them (RlyAppendRun), and a big
    // release moves Retrieve_Id__c on to its next part (RlyRaiseParts).
    private static final List<String> ADD_FIELDS = new List<String>{ 'Append_State__c', 'Test_Classes__c', 'Deletions__c',
        'Deletion_Count__c', 'Component_Count__c', 'Retrieve_Id__c', 'Validated_Head__c',
        'Validated_Attempt__c' };

    // The active Git connection, read once per transaction (git); forgetGit empties it when a connection is saved.
    private static RLY_Git_Connection__c activeGit;

    /**
     * @description A registered org with its sign-in fields (consumer key included: for Apex only, never sent to the page).
     * @param orgId the org record
     * @return the org, or null
     */
    public static RLY_Org__c org(Id orgId) {
        return orgId == null ? null : orgs(new Set<Id>{ orgId }).get(orgId);
    }

    /**
     * @description Registered orgs with their sign-in fields, by id (for Apex only, never sent to the page).
     * @param orgIds the org records
     * @return the orgs found, by id
     */
    public static Map<Id, RLY_Org__c> orgs(Set<Id> orgIds) {
        return new SystemAccess().readOrgs(orgIds);
    }

    /**
     * @description The first stage of the route (lowest Stage_Order__c): where releases go.
     * @return the stage, or null
     */
    public static RLY_Org__c firstStage() {
        return new SystemAccess().readFirstStage();
    }

    /**
     * @description The stages and the hub, by name: the route a hotfix's next stop is found on.
     * @return the orgs, without sign-in fields
     */
    public static List<RLY_Org__c> routeOrgs() {
        return pipelineOrgs(new Set<String>{ 'Stage', 'Hub' });
    }

    /**
     * @description Registered orgs with these roles, by name, with the pipeline's fields (never the sign-in fields): the
     * one read the data, sync, window, back promote and route readers share.
     * @param roles the roles (Developer, Stage, Hub, Back_Promote)
     * @return the orgs, by name
     */
    public static List<RLY_Org__c> pipelineOrgs(Set<String> roles) {
        return new SystemAccess().readPipelineOrgs(roles);
    }

    /**
     * @description The branches of the registered developer orgs, each once, by org name.
     * @return the branch names
     */
    public static List<String> developerBranches() {
        Set<String> seen = new Set<String>();
        List<String> out = new List<String>();
        for (RLY_Org__c o : new SystemAccess().readDevelopers()) {
            if (String.isNotBlank(o.Branch__c) && seen.add(o.Branch__c.trim())) {
                out.add(o.Branch__c.trim());
            }
        }
        return out;
    }

    /**
     * @description The hub's Git connection: the active one, else the oldest (build 46: one active connection), with
     * every field the tabs read. Read once per transaction; each call gets its own copy.
     * @return the connection, or null
     */
    public static RLY_Git_Connection__c git() {
        if (activeGit == null) {
            activeGit = new SystemAccess().readGit();
        }
        return activeGit == null ? null : activeGit.clone(true, true, true, true);
    }

    /**
     * @description A Git connection was saved: the next git() reads it again.
     */
    public static void forgetGit() {
        activeGit = null;
    }

    /**
     * @description The Git connection a release lives in (build 46): the one stamped on it at raise, else the active one.
     * A release raised before a move to another provider keeps working against its old repository.
     * @param rel the release
     * @return the connection, or null when the hub has none
     */
    public static RLY_Git_Connection__c gitFor(RLY_Release__c rel) {
        RLY_Git_Connection__c own = RlyGitConnections.byId(RlyGitConnections.connectionIdOf(rel));
        return own == null ? git() : own;
    }

    /**
     * @description A release with everything the flow and the page need.
     * @param releaseId the release
     * @return the release, or null
     */
    public static RLY_Release__c release(Id releaseId) {
        return new SystemAccess().readRelease(releaseId);
    }

    /**
     * @description A release's profile access (Profile_Access__c), read only where it's needed: it can be long.
     * @param releaseId the release
     * @return the JSON, or null
     */
    public static String profileAccess(Id releaseId) {
        return new SystemAccess().readProfileAccess(releaseId);
    }

    /**
     * @description The lines a release takes out on purpose (Remove_On_Purpose__c, build 60), read only where it's needed.
     * @param releaseId the release
     * @return the JSON, or null
     */
    public static String removeOnPurpose(Id releaseId) {
        return new SystemAccess().readRemoveOnPurpose(releaseId);
    }

    /**
     * @description The files a release had edited before raising (Raise_Edits__c, build 65), read only where needed.
     * @param releaseId the release
     * @return the JSON, or null
     */
    public static String raiseEdits(Id releaseId) {
        return new SystemAccess().readRaiseEdits(releaseId);
    }

    /**
     * @description A release's components.
     * @param releaseId the release
     * @return the items, by type and name
     */
    public static List<RLY_Release_Item__c> items(Id releaseId) {
        return new SystemAccess().readItems(releaseId);
    }

    /**
     * @description Releases for a list view: mine (raised by the current user), all, or approvals (waiting for an approver).
     * @param view mine, all or approvals
     * @return up to 200 releases, newest first (approvals: hotfixes first, then oldest first)
     */
    public static List<RLY_Release__c> releases(String view) {
        if (view == 'approvals') {
            return RlyReleaseQuery.waitingForApproval();
        }
        return RlyReleaseQuery.raisedBy(view == 'all' ? null : UserInfo.getUserId());
    }

    /**
     * @description Saves a new release and its items.
     * @param rel the release
     * @param items its items (Release__c is set here)
     */
    public static void insertRelease(RLY_Release__c rel, List<RLY_Release_Item__c> items) {
        if (rel.Git_Connection__c == null) {
            rel.Git_Connection__c = RlyGitConnections.activeId(); // build 46: the repository it starts in
        }
        new SystemAccess().insertAll(rel, items);
    }

    /**
     * @description Saves the fields the flow owns.
     * @param rel the release, as the flow changed it
     */
    public static void save(RLY_Release__c rel) {
        saveAll(new List<RLY_Release__c>{ rel });
    }

    /**
     * @description Saves the fields the flow owns on several releases (one update), then what follows from them.
     * @param rels the releases, as the flow changed them
     */
    public static void saveAll(List<RLY_Release__c> rels) {
        if (rels.isEmpty()) {
            return;
        }
        SystemAccess access = new SystemAccess();
        List<RLY_Release__c> rows = new List<RLY_Release__c>();
        for (RLY_Release__c rel : rels) {
            rows.add(access.withAddFields(rel, access.flowFields(rel)));
        }
        Map<Id, RLY_Release__c> priorRows = access.readPrior(new Map<Id, RLY_Release__c>(rows).keySet());
        access.updateRows(rows);
        RlyReleaseEffects.afterSave(rels);
        RlyReleaseTransitions.record(priorRows, rels);
        RlyReleaseLog.flush();
    }

    /**
     * @description A user's name (the approver on a Slack card).
     * @param userId the user
     * @return the name, or null
     */
    public static String userName(Id userId) {
        return userId == null ? null : new SystemAccess().readUserName(userId);
    }

    /** @description Shared hub records, read and written in system mode for the flow. */
    private without sharing class SystemAccess {

        /**
         * @description See RlyReleaseStore.orgs.
         * @param orgIds the org records
         * @return the orgs, by id
         */
        public Map<Id, RLY_Org__c> readOrgs(Set<Id> orgIds) {
            return new Map<Id, RLY_Org__c>([SELECT Id, Name, Role__c, My_Domain__c, Login_Type__c, Username__c, Consumer_Key__c, Client_Id__c,
                                                   Certificate__c, Branch__c, Git_Environment__c, Stage_Order__c, Code_Scan__c, Source_Tracking__c,
                                                   Can_Raise__c
                                            FROM RLY_Org__c WHERE Id IN :orgIds WITH SYSTEM_MODE]);
        }

        /**
         * @description See RlyReleaseStore.firstStage.
         * @return the stage, or null
         */
        public RLY_Org__c readFirstStage() {
            List<RLY_Org__c> rows = [SELECT Id, Name, Branch__c, Git_Environment__c, Code_Scan__c FROM RLY_Org__c
                                     WHERE Role__c = 'Stage' WITH SYSTEM_MODE ORDER BY Stage_Order__c ASC NULLS LAST, Name LIMIT 1];
            return rows.isEmpty() ? null : rows[0];
        }

        /**
         * @description See RlyReleaseStore.pipelineOrgs.
         * @param roles the roles
         * @return the orgs, by name
         */
        public List<RLY_Org__c> readPipelineOrgs(Set<String> roles) {
            return [SELECT Id, Name, Role__c, Branch__c, Git_Environment__c, Stage_Order__c, Status__c, Source_Tracking__c, Environment__c,
                           Hotfix_Two_Approvers__c, Code_Scan__c, Org_Id__c, Back_Promote_Approval__c, Back_Promote_When__c,
                           Synced_On__c, Sync_Status__c, CreatedDate, Window_Days__c, Window_From__c, Window_To__c,
                           Window_Time_Zone__c, Window_Freezes__c
                    FROM RLY_Org__c WHERE Role__c IN :roles WITH SYSTEM_MODE ORDER BY Name LIMIT 200];
        }

        /**
         * @description Registered developer orgs that have a branch.
         * @return the orgs, by name
         */
        public List<RLY_Org__c> readDevelopers() {
            return [SELECT Id, Name, Branch__c FROM RLY_Org__c WHERE Role__c = 'Developer' AND Branch__c != null
                    WITH SYSTEM_MODE ORDER BY Name LIMIT 200];
        }

        /**
         * @description See RlyReleaseStore.git.
         * @return the connection, or null
         */
        public RLY_Git_Connection__c readGit() {
            List<RLY_Git_Connection__c> rows = [SELECT Id, Name, Provider__c, Repository__c, Named_Credential__c, Pipeline__c, Pipeline_Branch__c,
                                                       Source_Path__c, Code_Scan__c, Status__c, Back_Promote__c, Active__c,
                                                       Status_Message__c, Last_Checked__c, Retention_Days__c, Archive_Nightly__c,
                                                       Retention_Changed_On__c, Retention_Changed_By__c, Retention_Changed_By__r.Name,
                                                       Retention_Previous_Days__c, Last_Nightly_Call__c, Last_Nightly_Result__c
                                                FROM RLY_Git_Connection__c WITH SYSTEM_MODE ORDER BY Active__c DESC, CreatedDate ASC LIMIT 1];
            return rows.isEmpty() ? null : rows[0];
        }

        /**
         * @description See RlyReleaseStore.release.
         * @param releaseId the release
         * @return the release, or null
         */
        public RLY_Release__c readRelease(Id releaseId) {
            List<RLY_Release__c> rows = [SELECT Id, Name, Title__c, Description__c, Status__c, Source_Org__c, Source_Org__r.Name,
                    Source_Org__r.Role__c, Source_Org__r.Branch__c, Source_Org__r.Slack_Channel__c, Source_Org__r.Slack_Post__c,
                    Target_Org__c, Target_Org__r.Name, Target_Org__r.Approval_In__c, Target_Org__r.Approve_In_Salesforce__c, Target_Org__r.Approve_In_Slack__c, Target_Org__r.Require_Git_Review__c, Target_Org__r.Slack_Channel__c,
                    Target_Org__r.Slack_Post__c, Check_Token__c, Slack_Channel_Id__c, Slack_Ts__c, Approved_Via__c,
                    Org_Label__c, Source_Branch__c, Target_Branch__c, Source_Environment__c,
                    Target_Environment__c, Retrieve_Id__c, PR_Number__c, PR_URL__c, Run_ID__c, Run_URL__c, Pending_Run__c, Sync_Paths__c,
                    Work_Items__c,
                    Checks_Requested__c, Last_Synced__c, Error_Message__c, Component_Count__c, Test_Classes__c,
                    Scan_Status__c, Scan_Violations__c, Scan_Blocking__c, Scan_Result__c, Scan_Bypassed_By__c, Scan_Bypassed_By__r.Name,
                    Scan_Bypass_Reason__c, Validation_Status__c, Validation_Result__c,
                    Approval_Status__c, Approved_By__c, Approved_By__r.Name, Approved_On__c, Approval_Comment__c,
                    Merge_Commit__c, Deploy_Status__c, Deploy_Result__c, CreatedDate, CreatedBy.Name, CreatedById,
                    Release_Type__c, Is_Hotfix__c, Hotfix_Reason__c, Promoted_In__c, Promoted_In__r.Name, Carried_Releases__c,
                    Second_Approved_By__c, Second_Approved_By__r.Name, Second_Approved_On__c, Back_Merge_Result__c,
                    Target_Org__r.Role__c, Target_Org__r.Hotfix_Two_Approvers__c, Target_Org__r.Branch__c, Source_Org__r.Git_Environment__c,
                    Deletions__c, Deletion_Count__c, Target_Org__r.Approval_Rule__c, Target_Org__r.Approval_Types__c, Target_Org__r.Code_Scan__c,
                    Flow_Actions__c, Flow_Results__c, Manual_Only__c, Append_State__c, Inactive_Triggers__c, Target_Org__r.Environment__c,
                    Git_Connection__c, Validated_Head__c, Validated_Attempt__c, Profile_Access_Count__c, Org_Drift__c
                FROM RLY_Release__c WHERE Id = :releaseId WITH SYSTEM_MODE];
            return rows.isEmpty() ? null : rows[0];
        }

        /**
         * @description See RlyReleaseStore.raiseEdits.
         * @param releaseId the release
         * @return the JSON, or null
         */
        public String readRaiseEdits(Id releaseId) {
            List<RLY_Release__c> rows = [SELECT Raise_Edits__c FROM RLY_Release__c WHERE Id = :releaseId WITH SYSTEM_MODE];
            return rows.isEmpty() ? null : rows[0].Raise_Edits__c;
        }

        /**
         * @description See RlyReleaseStore.removeOnPurpose.
         * @param releaseId the release
         * @return the JSON, or null
         */
        public String readRemoveOnPurpose(Id releaseId) {
            List<RLY_Release__c> rows = [SELECT Remove_On_Purpose__c FROM RLY_Release__c WHERE Id = :releaseId WITH SYSTEM_MODE];
            return rows.isEmpty() ? null : rows[0].Remove_On_Purpose__c;
        }

        /**
         * @description See RlyReleaseStore.profileAccess.
         * @param releaseId the release
         * @return the JSON, or null
         */
        public String readProfileAccess(Id releaseId) {
            List<RLY_Release__c> rows = [SELECT Profile_Access__c FROM RLY_Release__c WHERE Id = :releaseId WITH SYSTEM_MODE];
            return rows.isEmpty() ? null : rows[0].Profile_Access__c;
        }

        /**
         * @description See RlyReleaseStore.userName.
         * @param userId the user
         * @return the name, or null
         */
        public String readUserName(Id userId) {
            List<User> rows = [SELECT Name FROM User WHERE Id = :userId WITH SYSTEM_MODE LIMIT 1];
            return rows.isEmpty() ? null : rows[0].Name;
        }

        /**
         * @description See RlyReleaseStore.items.
         * @param releaseId the release
         * @return the items
         */
        public List<RLY_Release_Item__c> readItems(Id releaseId) {
            return [SELECT Id, Metadata_Type__c, Component_Name__c, Is_Deletion__c FROM RLY_Release_Item__c
                    WHERE Release__c = :releaseId WITH SYSTEM_MODE ORDER BY Metadata_Type__c, Component_Name__c LIMIT 5000];
        }

        /**
         * @description See RlyReleaseStore.insertRelease.
         * @param rel the release
         * @param items its items
         */
        public void insertAll(RLY_Release__c rel, List<RLY_Release_Item__c> items) {
            insert as system rel;
            for (RLY_Release_Item__c i : items) {
                i.Release__c = rel.Id;
            }
            insert as system items;
        }

        /**
         * @description The releases as saved before this save, for the history (RlyReleaseTransitions).
         * @param ids the releases
         * @return the releases by Id
         */
        public Map<Id, RLY_Release__c> readPrior(Set<Id> ids) {
            return new Map<Id, RLY_Release__c>([SELECT Id, Status__c, Approval_Status__c, Approved_By__c, Second_Approved_By__c,
                    Scan_Status__c, Validation_Status__c, PR_URL__c, Back_Merge_Result__c
                FROM RLY_Release__c WHERE Id IN :ids WITH SYSTEM_MODE]);
        }

        /**
         * @description Saves releases (see RlyReleaseStore.saveAll).
         * @param rows the rows built by flowFields
         */
        public void updateRows(List<RLY_Release__c> rows) {
            update as system rows;
        }

        /**
         * @description Only the fields the flow owns; relationship fields from the query can't be saved.
         * @param rel the release
         * @return the row to save
         */
        public RLY_Release__c flowFields(RLY_Release__c rel) {
            return new RLY_Release__c(Id = rel.Id, Status__c = rel.Status__c, Source_Branch__c = rel.Source_Branch__c,
                PR_Number__c = rel.PR_Number__c, PR_URL__c = rel.PR_URL__c, Run_ID__c = rel.Run_ID__c, Run_URL__c = rel.Run_URL__c,
                Pending_Run__c = rel.Pending_Run__c, Checks_Requested__c = rel.Checks_Requested__c, Last_Synced__c = rel.Last_Synced__c,
                Error_Message__c = rel.Error_Message__c, Scan_Status__c = rel.Scan_Status__c, Scan_Violations__c = rel.Scan_Violations__c,
                Scan_Blocking__c = rel.Scan_Blocking__c, Scan_Result__c = rel.Scan_Result__c, Scan_Bypassed_By__c = rel.Scan_Bypassed_By__c,
                Scan_Bypass_Reason__c = rel.Scan_Bypass_Reason__c, Validation_Status__c = rel.Validation_Status__c,
                Validation_Result__c = rel.Validation_Result__c, Approval_Status__c = rel.Approval_Status__c,
                Approved_By__c = rel.Approved_By__c, Approved_On__c = rel.Approved_On__c, Approval_Comment__c = rel.Approval_Comment__c,
                Merge_Commit__c = rel.Merge_Commit__c, Deploy_Status__c = rel.Deploy_Status__c, Deploy_Result__c = rel.Deploy_Result__c,
                Check_Token__c = rel.Check_Token__c, Slack_Channel_Id__c = rel.Slack_Channel_Id__c, Slack_Ts__c = rel.Slack_Ts__c,
                Approved_Via__c = rel.Approved_Via__c, Second_Approved_By__c = rel.Second_Approved_By__c,
                Second_Approved_On__c = rel.Second_Approved_On__c, Back_Merge_Result__c = rel.Back_Merge_Result__c,
                Flow_Results__c = rel.Flow_Results__c, Org_Drift__c = rel.Org_Drift__c);
        }

        /**
         * @description Adds the fields an add to an open release changes (RlyAppendRun), when the release carries them.
         * @param rel the release, as the flow changed it
         * @param row the row to save
         * @return the row
         */
        public RLY_Release__c withAddFields(RLY_Release__c rel, RLY_Release__c row) {
            Map<String, Object> present = rel.getPopulatedFieldsAsMap();
            for (String field : ADD_FIELDS) {
                if (present.containsKey(field)) {
                    row.put(field, present.get(field));
                }
            }
            return row;
        }
    }
}
