/**
 * @description Build 65 (demo request, Nov 30): Pipeline Monitor's Other branches. The branches in a repository that no
 * release is behind: a team's work pushed from VS Code, a fix made in the Git provider. Release Relay leaves out the
 * repository's default and pipeline branch, every route org's branch, every release's branch (recorded on the release,
 * or named the way releases name them: feature/, hotfix/ or promote/ and the release number) and its own branches
 * (release-relay*, relay/pipeline-files-*). Read from Git only when asked (Read on the page): two calls on GitLab, and on
 * GitHub one more per shown branch, for at most MAX_DESCRIBED of them.
 */
public with sharing class RlyOtherBranches {

    /** @description The most branches listed from Git. */
    public static final Integer MAX_LISTED = 300;
    /** @description The most other branches shown, newest commit first. */
    public static final Integer MAX_SHOWN = 40;
    /** @description The most open requests read. */
    public static final Integer MAX_REQUESTS = 100;

    private static final Pattern RELEASE_BRANCH = Pattern.compile('(?i)^(feature|hotfix|promote)/rel-\\d+$');
    private static final Pattern OWN_BRANCH = Pattern.compile('(?i)^(release-relay.*|relay/pipeline-files-.*)$');

    /** @description What the page shows. */
    public class View {
        /** @description The provider's name, for example GitLab. */
        @AuraEnabled public String provider;
        /** @description The repository read. */
        @AuraEnabled public String repository;
        /** @description When Git was read. */
        @AuraEnabled public Datetime readAt;
        /** @description The other branches, newest commit first. */
        @AuraEnabled public List<Row> rows = new List<Row>();
        /** @description Other branches left off the list (more than MAX_SHOWN). */
        @AuraEnabled public Integer notShown = 0;
        /** @description Route and pipeline branches left out. */
        @AuraEnabled public Integer routeCount = 0;
        /** @description Release branches left out (they're in Active branches and on their releases). */
        @AuraEnabled public Integer releaseCount = 0;
        /** @description Release Relay's own branches left out. */
        @AuraEnabled public Integer ownCount = 0;
        /** @description True when the repository has more branches than MAX_LISTED (only the first are read). */
        @AuraEnabled public Boolean truncated = false;
        /** @description Why Git couldn't be read, or null. */
        @AuraEnabled public String error;
    }

    /** @description One other branch. */
    public class Row {
        /** @description Its name. */
        @AuraEnabled public String name;
        /** @description Link to it. */
        @AuraEnabled public String url;
        /** @description Its last commit's time, or null. */
        @AuraEnabled public Datetime committedOn;
        /** @description Who made its last commit, or null. */
        @AuraEnabled public String author;
        /** @description Merged into the default branch: true or false, or null when the provider doesn't say. */
        @AuraEnabled public Boolean merged;
        /** @description Its open request's number, or null. */
        @AuraEnabled public Integer requestNumber;
        /** @description The branch its open request merges into. */
        @AuraEnabled public String requestTarget;
        /** @description Link to its open request. */
        @AuraEnabled public String requestUrl;
    }

    /**
     * @description Reads the other branches of a connection's repository.
     * @param conn the Git connection
     * @return the view; error is set when Git couldn't be read
     */
    public static View read(RLY_Git_Connection__c conn) {
        View v = new View();
        v.repository = conn.Repository__c;
        v.provider = conn.Provider__c;
        v.readAt = System.now();
        try {
            RlyGit git = RlyGit.forConnection(conn);
            v.provider = git.providerLabel();
            List<RlyGitBranches.BranchInfo> listed = RlyGitBranches.listBranches(git, MAX_LISTED);
            v.truncated = listed.size() >= MAX_LISTED;
            List<RlyGitBranches.BranchInfo> others = sortOut(listed, conn, v);
            List<RlyGitBranches.BranchInfo> shown = newestFirst(others);
            if (shown.size() > MAX_SHOWN) {
                v.notShown = shown.size() - MAX_SHOWN;
                shown = slice(shown, MAX_SHOWN);
            }
            RlyGitBranches.describeBranches(git, shown);
            Map<String, RlyGitBranches.OpenRequest> requests = bySource(shown.isEmpty() ? new List<RlyGitBranches.OpenRequest>()
                : RlyGitBranches.openRequests(git, MAX_REQUESTS));
            for (RlyGitBranches.BranchInfo b : newestFirst(shown)) {
                v.rows.add(rowOf(b, requests.get(b.name)));
            }
        } catch (Exception e) {
            v.error = e.getMessage();
        }
        return v;
    }

    /**
     * @description The listed branches that no route, release or Release Relay itself owns; counts what's left out.
     * @param listed the branches Git listed
     * @param conn the Git connection (its pipeline branch is left out)
     * @param v the view, whose counts are set
     * @return the other branches
     */
    public static List<RlyGitBranches.BranchInfo> sortOut(List<RlyGitBranches.BranchInfo> listed, RLY_Git_Connection__c conn, View v) {
        Set<String> route = routeBranches(conn);
        Set<String> releases = RlyRunMonitorQueries.releaseBranches();
        List<RlyGitBranches.BranchInfo> others = new List<RlyGitBranches.BranchInfo>();
        for (RlyGitBranches.BranchInfo b : listed) {
            if (String.isBlank(b.name)) {
                continue;
            }
            if (route.contains(b.name)) {
                v.routeCount++;
            } else if (releases.contains(b.name) || RELEASE_BRANCH.matcher(b.name).matches()) {
                v.releaseCount++;
            } else if (OWN_BRANCH.matcher(b.name).matches()) {
                v.ownCount++;
            } else {
                others.add(b);
            }
        }
        return others;
    }

    // Every route org's branch and the connection's pipeline branch.
    private static Set<String> routeBranches(RLY_Git_Connection__c conn) {
        Set<String> route = new Set<String>();
        for (RLY_Org__c o : RlyReleaseStore.pipelineOrgs(new Set<String>{ 'Developer', 'Stage', 'Hub', 'Back_Promote' })) {
            route.add(String.isBlank(o.Branch__c) ? '' : o.Branch__c.trim());
        }
        route.add(String.isBlank(conn.Pipeline_Branch__c) ? '' : conn.Pipeline_Branch__c.trim());
        route.remove('');
        return route;
    }

    // Newest commit first; branches without a time (not described yet) keep their order after them.
    private static List<RlyGitBranches.BranchInfo> newestFirst(List<RlyGitBranches.BranchInfo> branches) {
        List<Sortable> wrapped = new List<Sortable>();
        for (Integer i = 0; i < branches.size(); i++) {
            wrapped.add(new Sortable(branches[i], i));
        }
        wrapped.sort();
        List<RlyGitBranches.BranchInfo> out = new List<RlyGitBranches.BranchInfo>();
        for (Sortable s : wrapped) {
            out.add(s.branch);
        }
        return out;
    }

    private static List<RlyGitBranches.BranchInfo> slice(List<RlyGitBranches.BranchInfo> branches, Integer count) {
        List<RlyGitBranches.BranchInfo> out = new List<RlyGitBranches.BranchInfo>();
        for (Integer i = 0; i < count && i < branches.size(); i++) {
            out.add(branches[i]);
        }
        return out;
    }

    private static Map<String, RlyGitBranches.OpenRequest> bySource(List<RlyGitBranches.OpenRequest> requests) {
        Map<String, RlyGitBranches.OpenRequest> out = new Map<String, RlyGitBranches.OpenRequest>();
        for (RlyGitBranches.OpenRequest r : requests) {
            if (String.isNotBlank(r.source) && !out.containsKey(r.source)) {
                out.put(r.source, r); // the newest open request from the branch
            }
        }
        return out;
    }

    private static Row rowOf(RlyGitBranches.BranchInfo b, RlyGitBranches.OpenRequest request) {
        Row r = new Row();
        r.name = b.name;
        r.url = b.url;
        r.committedOn = b.committedOn;
        r.author = b.author;
        r.merged = b.merged;
        if (request != null) {
            r.requestNumber = request.prNumber;
            r.requestTarget = request.target;
            r.requestUrl = request.url;
        }
        return r;
    }

    // A branch with its listed position, sorted newest commit first, then by position.
    private class Sortable implements Comparable {
        private RlyGitBranches.BranchInfo branch;
        private Integer position;

        Sortable(RlyGitBranches.BranchInfo branch, Integer position) {
            this.branch = branch;
            this.position = position;
        }

        /**
         * @description Newest commit first, then the listed order.
         * @param other another Sortable
         * @return negative when this one comes first
         */
        public Integer compareTo(Object other) {
            Sortable o = (Sortable) other;
            Datetime mine = branch.committedOn;
            Datetime theirs = o.branch.committedOn;
            if (mine != null && theirs != null && mine != theirs) {
                return mine > theirs ? -1 : 1;
            }
            if ((mine == null) != (theirs == null)) {
                return mine == null ? 1 : -1;
            }
            return position - o.position;
        }
    }
}
