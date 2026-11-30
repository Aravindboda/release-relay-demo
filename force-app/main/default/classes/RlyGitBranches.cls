/**
 * @description Build 65 (demo request, Nov 30): a repository's branches and open pull or merge requests, for Pipeline
 * Monitor's Other branches (RlyOtherBranches). Sent through the provider's public request() like RlyRelayUpdateGit, so
 * RlyGitHub and RlyGitLab keep their size. GitHub lists branch names only, so each shown branch's last commit is read
 * on its own (describeBranches); GitLab's list has the commit, its author and whether the branch is merged. Other
 * providers say the listing isn't available yet.
 */
public with sharing class RlyGitBranches {

    private static final Integer PAGE_SIZE = 100;
    private static final Integer LIST_PAGES = 3;
    private static final String GITLAB = 'GitLab';
    private static final String GET = 'GET';

    /** @description A branch as the provider lists it. */
    public class BranchInfo {
        /** @description Its name. */
        public String name;
        /** @description Its last commit's id. */
        public String sha;
        /** @description When its last commit was made, or null when not known yet. */
        public Datetime committedOn;
        /** @description Who made its last commit, or null. */
        public String author;
        /** @description Merged into the default branch: true or false, or null when the provider doesn't say. */
        public Boolean merged;
        /** @description Link to the branch in the provider. */
        public String url;
    }

    /** @description An open pull or merge request. */
    public class OpenRequest {
        /** @description Its number (GitLab: the merge request's iid). */
        public Integer prNumber;
        /** @description Link to it. */
        public String url;
        /** @description The branch it merges from. */
        public String source;
        /** @description The branch it merges into. */
        public String target;
    }

    /**
     * @description The repository's branches, up to a number (100 a page, at most three pages).
     * @param git the connection's provider
     * @param maxCount the most to list
     * @return the branches, as the provider orders them (by name)
     */
    public static List<BranchInfo> listBranches(RlyGit git, Integer maxCount) {
        String kind = kindOf(git);
        List<BranchInfo> out = new List<BranchInfo>();
        for (Integer page = 1; page <= LIST_PAGES; page++) {
            List<Object> rows = readList(git, branchesPath(git, kind, page), 'Listing branches');
            for (Object o : rows) {
                out.add(kind == GITLAB ? gitLabBranch(asMap(o)) : gitHubBranch(git, asMap(o)));
            }
            if (rows.size() < PAGE_SIZE || out.size() >= maxCount) {
                break;
            }
        }
        while (out.size() > maxCount) {
            out.remove(out.size() - 1);
        }
        return out;
    }

    /**
     * @description Fills in each branch's last commit time and author where the list didn't have them: on GitHub one
     * call per branch (GET /commits/{sha}); a branch whose commit can't be read stays without them.
     * @param git the connection's provider
     * @param branches the branches to fill in, a few dozen at most
     */
    public static void describeBranches(RlyGit git, List<BranchInfo> branches) {
        if (kindOf(git) == GITLAB) {
            return; // GitLab's list already has them
        }
        for (BranchInfo b : branches) {
            HttpResponse res = String.isBlank(b.sha) ? null
                : git.request(new RlyGitRequest(GET, gitHubRepo(git) + '/commits/' + RlyGitRequest.encode(b.sha), null));
            if (res?.getStatusCode() == 200) {
                Map<String, Object> who = asMap(asMap(asMap(JSON.deserializeUntyped(res.getBody())).get('commit')).get('author'));
                b.author = RlySyncParse.text(who.get('name'));
                b.committedOn = RlyRunTime.toTime(who.get('date'));
            }
        }
    }

    /**
     * @description The open pull or merge requests, newest first, one page.
     * @param git the connection's provider
     * @param maxCount the most to read (100 at most)
     * @return the requests
     */
    public static List<OpenRequest> openRequests(RlyGit git, Integer maxCount) {
        String kind = kindOf(git);
        Integer size = Math.min(maxCount, PAGE_SIZE);
        String path = kind == GITLAB
            ? RlyGitLabRuns.project(git, '/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=' + size)
            : gitHubRepo(git) + '/pulls?state=open&sort=updated&direction=desc&per_page=' + size;
        List<OpenRequest> out = new List<OpenRequest>();
        for (Object o : readList(git, path, 'Reading open requests')) {
            out.add(kind == GITLAB ? gitLabRequest(asMap(o)) : gitHubRequest(asMap(o)));
        }
        return out;
    }

    // GitHub or GitLab; any other provider can't list branches in the hub yet.
    private static String kindOf(RlyGit git) {
        String provider = git.connection().Provider__c;
        if (provider != 'GitHub' && provider != GITLAB) {
            throw new RlyGit.GitException('Listing branches isn\'t available for ' + provider + ' in the hub yet. Use GitHub or GitLab for now.');
        }
        return provider;
    }

    private static String branchesPath(RlyGit git, String kind, Integer page) {
        String query = '?per_page=' + PAGE_SIZE + '&page=' + page;
        return kind == GITLAB ? RlyGitLabRuns.project(git, '/repository/branches' + query) : gitHubRepo(git) + '/branches' + query;
    }

    private static String gitHubRepo(RlyGit git) {
        return '/repos/' + git.connection().Repository__c.trim();
    }

    private static List<Object> readList(RlyGit git, String path, String action) {
        HttpResponse res = git.request(new RlyGitRequest(GET, path, null));
        git.requireOk(res, action);
        Object parsed = JSON.deserializeUntyped(res.getBody());
        return parsed instanceof List<Object> ? (List<Object>) parsed : new List<Object>();
    }

    private static Map<String, Object> asMap(Object value) {
        return value instanceof Map<String, Object> ? (Map<String, Object>) value : new Map<String, Object>();
    }

    private static BranchInfo gitHubBranch(RlyGit git, Map<String, Object> m) {
        BranchInfo b = new BranchInfo();
        b.name = RlySyncParse.text(m.get('name'));
        b.sha = RlySyncParse.text(asMap(m.get('commit')).get('sha'));
        b.url = git.branchUrl(b.name);
        return b;
    }

    private static BranchInfo gitLabBranch(Map<String, Object> m) {
        Map<String, Object> lastCommit = asMap(m.get('commit'));
        BranchInfo b = new BranchInfo();
        b.name = RlySyncParse.text(m.get('name'));
        b.url = RlySyncParse.text(m.get('web_url'));
        b.merged = m.get('merged') == true;
        b.sha = RlySyncParse.text(lastCommit.get('id'));
        b.author = RlySyncParse.text(lastCommit.get('author_name'));
        b.committedOn = RlyRunTime.toTime(lastCommit.get('committed_date'));
        return b;
    }

    private static OpenRequest gitHubRequest(Map<String, Object> m) {
        OpenRequest r = new OpenRequest();
        r.prNumber = RlySyncParse.toInt(m.get('number'));
        r.url = RlySyncParse.text(m.get('html_url'));
        r.source = RlySyncParse.text(asMap(m.get('head')).get('ref'));
        r.target = RlySyncParse.text(asMap(m.get('base')).get('ref'));
        return r;
    }

    private static OpenRequest gitLabRequest(Map<String, Object> m) {
        OpenRequest r = new OpenRequest();
        r.prNumber = RlySyncParse.toInt(m.get('iid'));
        r.url = RlySyncParse.text(m.get('web_url'));
        r.source = RlySyncParse.text(m.get('source_branch'));
        r.target = RlySyncParse.text(m.get('target_branch'));
        return r;
    }
}
