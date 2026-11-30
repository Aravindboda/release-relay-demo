/**
 * @description Promote tab: per stage, the releases deployed to it and waiting to go to its next stop (hotfixes first,
 * then oldest deploy first), each with its components so the page can show which older releases go too and which newer
 * one must be added (RlyPromoteOverlap, checked again on promote), and promoting a choice of them as one promotion
 * (RlyPromotion). Approvers and admins promote.
 */
public with sharing class RlyPromoteController {

    /** @description What the Promote tab shows. */
    public class PromoteBoard {
        /** @description The current user may promote (approvers and admins). */
        @AuraEnabled public Boolean canPromote;
        /** @description Each stage with a next stop, in route order. */
        @AuraEnabled public List<PromoteStage> stages = new List<PromoteStage>();
    }

    /** @description One stage and its next stop. */
    public class PromoteStage {
        /** @description The stage org. */
        @AuraEnabled public Id stageId;
        /** @description Its name. */
        @AuraEnabled public String stageName;
        /** @description Its branch. */
        @AuraEnabled public String stageBranch;
        /** @description The next stop. */
        @AuraEnabled public Id nextId;
        /** @description Its name. */
        @AuraEnabled public String nextName;
        /** @description Its branch. */
        @AuraEnabled public String nextBranch;
        /** @description Releases waiting in the stage: hotfixes first, then oldest deploy first. */
        @AuraEnabled public List<Ready> ready = new List<Ready>();
    }

    /** @description A release waiting to be promoted. */
    public class Ready {
        /** @description The release. */
        @AuraEnabled public Id id;
        /** @description Its number. */
        @AuraEnabled public String name;
        /** @description Its title. */
        @AuraEnabled public String title;
        /** @description A hotfix. */
        @AuraEnabled public Boolean isHotfix;
        /** @description Why it's a hotfix, or null. */
        @AuraEnabled public String hotfixReason;
        /** @description When it was deployed to the stage. */
        @AuraEnabled public Datetime deployedOn;
        /** @description Who raised it. */
        @AuraEnabled public String raisedBy;
        /** @description Its test classes. */
        @AuraEnabled public List<String> tests;
        /** @description Its number of components. */
        @AuraEnabled public Integer componentCount;
        /** @description Its number of deletions. */
        @AuraEnabled public Integer deletionCount;
        /** @description Its number of manual steps (they travel with it; getSteps lists them). */
        @AuraEnabled public Integer manualSteps = 0;
        /** @description It has only manual steps (no metadata, no merge commit). */
        @AuraEnabled public Boolean manualOnly;
        /** @description Its components and deletions as Type:Name (the page finds overlaps with them, RlyPromoteOverlap). */
        @AuraEnabled public List<String> components = new List<String>();
        /** @description Build 65: the tickets the release carries (work items), so the Promote search finds them. */
        @AuraEnabled public List<String> tickets = new List<String>();
        /** @description Set when its latest rollback put this stage back the way it was before it (it stays listed and can be picked); otherwise null. */
        @AuraEnabled public RolledBack rolledBack;
    }

    /** @description A rollback of a waiting release in its stage (the Promote tab's "Rolled back in" pill). */
    public class RolledBack {
        /** @description When the rollback was started (or finished), or null. */
        @AuraEnabled public Datetime rolledOn;
        /** @description Why it was rolled back, or null. */
        @AuraEnabled public String why;
    }

    /**
     * @description The stages and what waits in each.
     * @return the board
     */
    @AuraEnabled
    public static PromoteBoard getPromote() {
        try {
            PromoteBoard board = new PromoteBoard();
            board.canPromote = canPromote();
            List<RLY_Org__c> route = RlyRouteRules.ordered(RlyReleaseStore.routeOrgs());
            Map<Id, PromoteStage> byStage = new Map<Id, PromoteStage>();
            for (Integer i = 0; i < route.size() - 1; i++) {
                if (route[i].Role__c == 'Stage') {
                    PromoteStage s = toStage(route[i], route[i + 1]);
                    board.stages.add(s);
                    byStage.put(s.stageId, s);
                }
            }
            List<RLY_Release__c> waiting = RlyPromoteStore.readyIn(byStage.keySet());
            Set<Id> waitingIds = new Map<Id, RLY_Release__c>(waiting).keySet();
            Map<Id, Integer> stepCounts = RlyManualStepStore.stepCounts(waitingIds);
            Map<Id, Set<String>> keys = RlyPromoteOverlap.componentsOf(waitingIds);
            Map<Id, List<String>> tickets = ticketsOf(waitingIds);
            for (RLY_Release__c r : waiting) {
                Ready x = toReady(r);
                x.manualSteps = stepCounts.containsKey(r.Id) ? stepCounts.get(r.Id) : 0;
                x.components = new List<String>(keys.get(r.Id));
                x.tickets = tickets.containsKey(r.Id) ? tickets.get(r.Id) : new List<String>();
                byStage.get(r.Target_Org__c).ready.add(x);
            }
            return board;
        } catch (Exception e) {
            throw RlyReleaseException.toAura(e);
        }
    }

    /**
     * @description Promotes releases from a stage to its next stop: saves the promotion (it starts on its page).
     * @param requestJson {stageId, releaseIds:[...], title}
     * @return the promotion's Id
     */
    @AuraEnabled
    public static Id promote(String requestJson) {
        RlyHubGuard.requireHub();
        try {
            if (!canPromote()) {
                throw new RlyReleaseException('Only approvers can promote releases (permission set Release Relay Approver).');
            }
            RlyPromotion.Request req = (RlyPromotion.Request) JSON.deserialize(requestJson, RlyPromotion.Request.class);
            return RlyPromotion.create(req);
        } catch (Exception e) {
            throw RlyReleaseException.toAura(e);
        }
    }

    // Build 65: each waiting release's tickets, in ticket order (RlyWorkStore reads them).
    private static Map<Id, List<String>> ticketsOf(Set<Id> releaseIds) {
        Map<Id, List<String>> byRelease = new Map<Id, List<String>>();
        if (releaseIds.isEmpty()) {
            return byRelease;
        }
        for (RLY_Work_Item__c w : RlyWorkStore.forReleases(releaseIds)) {
            if (String.isBlank(w.Ticket__c)) {
                continue;
            }
            if (!byRelease.containsKey(w.Release__c)) {
                byRelease.put(w.Release__c, new List<String>());
            }
            byRelease.get(w.Release__c).add(w.Ticket__c);
        }
        return byRelease;
    }

    private static Boolean canPromote() {
        return RlyReleaseAccess.isApprover();
    }

    private static PromoteStage toStage(RLY_Org__c stage, RLY_Org__c nextOrg) {
        PromoteStage s = new PromoteStage();
        s.stageId = stage.Id;
        s.stageName = stage.Name;
        s.stageBranch = stage.Branch__c;
        s.nextId = nextOrg.Id;
        s.nextName = nextOrg.Name;
        s.nextBranch = nextOrg.Branch__c;
        return s;
    }

    private static Ready toReady(RLY_Release__c r) {
        Ready x = new Ready();
        x.id = r.Id;
        x.name = r.Name;
        x.title = r.Title__c;
        x.isHotfix = r.Is_Hotfix__c == true;
        x.hotfixReason = r.Hotfix_Reason__c;
        x.deployedOn = r.Last_Synced__c;
        x.raisedBy = r.CreatedBy == null ? null : r.CreatedBy.Name;
        x.tests = RlyReleasePhase.tests(r);
        x.componentCount = r.Component_Count__c == null ? 0 : r.Component_Count__c.intValue();
        x.deletionCount = r.Deletion_Count__c == null ? 0 : r.Deletion_Count__c.intValue();
        x.manualOnly = RlyManualOnly.isManualOnly(r);
        if (r.Rollback_Status__c == 'Rolled_Back' && r.Rollback_Org__c != null && r.Rollback_Org__c == r.Target_Org__c) {
            x.rolledBack = new RolledBack();
            x.rolledBack.rolledOn = r.Rollback_On__c;
            x.rolledBack.why = r.Rollback_Reason__c;
        }
        return x;
    }
}
