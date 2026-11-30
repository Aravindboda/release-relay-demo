/**
 * @description GitHub REST API, through the Named Credential (URL https://api.github.com).
 * Token: fine-grained, on this repository, with Contents and Pull requests: Read and write,
 * Actions: Read and write, and Workflows: Read and write (to update the workflow file).
 */
public with sharing class RlyGitHub extends RlyGit {

    private static final Pattern REPO = Pattern.compile('^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$');
    /** @description Build 65: branches and pull requests are read 100 a page, at most three pages of branches. */
    private static final Integer PAGE_SIZE = 100;
    private static final Integer LIST_PAGES = 3;

    /**
     * @description The shape of a GitHub repository name.
     * @return owner/repository
     */
    protected override Pattern repositoryPattern() {
        return REPO;
    }

    /**
     * @description The shape of a GitHub repository name, in words.
     * @return owner/repository
     */
    public override String repositoryHint() {
        return 'owner/repository';
    }

    /**
     * @description The provider's name as people know it.
     * @return GitHub
     */
    public override String providerLabel() {
        return 'GitHub';
    }

    protected override Map<String, String> headers() {
        return new Map<String, String>{ 'Accept' => 'application/vnd.github+json', 'X-GitHub-Api-Version' => '2022-11-28' };
    }

    private String repo() {
        return '/repos/' + conn.Repository__c.trim();
    }

    /**
     * @description The repository's default branch.
     * @return the branch name
     */
    public override String defaultBranch() {
        HttpResponse res = send('GET', repo(), null);
        assertOk(res, 'Opening ' + conn.Repository__c);
        return String.valueOf(((Map<String, Object>) parse(res)).get('default_branch'));
    }

    /**
     * @description Whether a branch exists.
     * @param branch the branch name
     * @return true when it exists
     */
    public override Boolean branchExists(String branch) {
        HttpResponse res = send('GET', repo() + '/branches/' + enc(branch), null);
        if (res.getStatusCode() == 404) {
            return false;
        }
        assertOk(res, 'Branch lookup');
        return true;
    }

    /**
     * @description The latest commit on a branch (GET /branches/{branch}, commit.sha).
     * @param branch the branch name
     * @return the commit SHA, or null when the branch isn't there
     */
    public override String branchHead(String branch) {
        HttpResponse res = send('GET', repo() + '/branches/' + enc(branch), null);
        if (res.getStatusCode() == 404) {
            return null;
        }
        assertOk(res, 'Branch lookup');
        Object commitInfo = ((Map<String, Object>) parse(res)).get('commit');
        return commitInfo == null ? null : String.valueOf(((Map<String, Object>) commitInfo).get('sha'));
    }

    /**
     * @description Whether a file exists on a branch.
     * @param path path in the repository
     * @param ref the branch
     * @return true when it exists
     */
    public override Boolean fileExists(String path, String ref) {
        HttpResponse res = send('GET', repo() + '/contents/' + encPath(path) + '?ref=' + enc(ref), null);
        if (res.getStatusCode() == 404) {
            return false;
        }
        assertOk(res, 'File lookup');
        return true;
    }

    /**
     * @description Creates a branch at another branch's latest commit.
     * @param branch the new branch
     * @param fromRef the branch to start from
     */
    public override void createBranch(String branch, String fromRef) {
        HttpResponse ref = send('GET', repo() + '/git/ref/heads/' + encPath(fromRef), null);
        if (ref.getStatusCode() == 404) {
            throw new GitException('Branch ' + fromRef + ' wasn\'t found in ' + conn.Repository__c + '.');
        }
        assertOk(ref, 'Branch lookup');
        String sha = String.valueOf(((Map<String, Object>) ((Map<String, Object>) parse(ref)).get('object')).get('sha'));
        HttpResponse res = send('POST', repo() + '/git/refs',
            JSON.serialize(new Map<String, Object>{ 'ref' => 'refs/heads/' + branch, 'sha' => sha }));
        assertOk(res, 'Creating branch ' + branch);
    }

    /**
     * @description Creates or replaces a file on a branch (the current sha is sent when the file exists).
     * @param file the file and its commit
     * @return link to the commit (commit.html_url), or null
     */
    public override String putFile(RlyGitFile file) {
        String contentPath = repo() + '/contents/' + encPath(file.path);
        Map<String, Object> body = new Map<String, Object>{ 'message' => file.message, 'content' => file.base64Content, 'branch' => file.branch };
        HttpResponse existing = send('GET', contentPath + '?ref=' + enc(file.branch), null);
        if (existing.getStatusCode() == 200) {
            body.put('sha', ((Map<String, Object>) parse(existing)).get('sha'));
        }
        HttpResponse res = sendRetryingConflicts('PUT', contentPath, JSON.serialize(body));
        assertOk(res, 'Committing ' + file.path);
        return commitLink(res);
    }

    // commit.html_url of a contents answer; null when the answer has none.
    private String commitLink(HttpResponse res) {
        try {
            return (String) ((Map<String, Object>) ((Map<String, Object>) parse(res)).get('commit')).get('html_url');
        } catch (Exception e) {
            return null;
        }
    }

    /**
     * @description A file's raw content.
     * @param path path in the repository
     * @param ref the branch
     * @return the content, or null when it isn't there
     */
    public override String getFileRaw(String path, String ref) {
        HttpResponse res = send(new RlyGitRequest('GET', repo() + '/contents/' + encPath(path) + '?ref=' + enc(ref), null)
            .withHeader('Accept', 'application/vnd.github.raw'));
        if (res.getStatusCode() == 404) {
            return null;
        }
        assertOk(res, 'Reading ' + path);
        return res.getBody();
    }

    /**
     * @description The paths of every file on a branch under a path (GET /git/trees/{branch}?recursive=1), read by
     * scanning the answer (RlyGitTree), not as a document.
     * @param branch the branch
     * @param path the folder, for example force-app/main/default (blank: the whole branch)
     * @return the file paths
     */
    public override List<String> listFiles(String branch, String path) {
        HttpResponse res = send('GET', repo() + '/git/trees/' + encPath(branch) + '?recursive=1', null);
        assertOk(res, 'Listing the files on ' + branch);
        return RlyGitTree.filesUnder(RlyGitTree.read(res.getBody()), path);
    }

    /**
     * @description Starts the workflow (workflow_dispatch) with these inputs (signed by RlyGit.startPipeline).
     * @param inputs the workflow inputs
     */
    protected override void dispatchPipeline(Map<String, String> inputs) {
        HttpResponse res = send('POST', repo() + '/actions/workflows/' + enc(conn.Pipeline__c.trim()) + '/dispatches',
            JSON.serialize(new Map<String, Object>{ 'ref' => conn.Pipeline_Branch__c.trim(), 'inputs' => inputs }));
        assertOk(res, 'Starting the pipeline');
    }

    /**
     * @description The newest workflow run with this title.
     * @param title the run title
     * @return the run, or null
     */
    public override Run findRun(String title) {
        HttpResponse res = send('GET', repo() + '/actions/workflows/' + enc(conn.Pipeline__c.trim())
            + '/runs?event=workflow_dispatch&per_page=50', null);
        assertOk(res, 'Reading pipeline runs');
        Object runs = ((Map<String, Object>) parse(res)).get('workflow_runs');
        for (Object o : runs == null ? new List<Object>() : (List<Object>) runs) {
            Map<String, Object> r = (Map<String, Object>) o;
            if (RlyRunTitles.matches(String.valueOf(r.get('display_title')), title)) {
                return toRun(r); // newest first
            }
        }
        return null;
    }

    private Run toRun(Map<String, Object> r) {
        Run run = new Run();
        run.id = String.valueOf(r.get('id'));
        run.url = String.valueOf(r.get('html_url'));
        run.status = String.valueOf(r.get('status'));
        run.conclusion = r.get('conclusion') == null ? null : String.valueOf(r.get('conclusion'));
        run.createdAt = RlyRunTime.toTime(r.get('created_at'));
        return run;
    }

    /**
     * @description The newest pull request from branch into target.
     * @param branch the source branch
     * @param target the target branch
     * @return the pull request, or null
     */
    public override PullRequest findPullRequest(String branch, String target) {
        String owner = conn.Repository__c.trim().substringBefore('/');
        HttpResponse res = send('GET', repo() + '/pulls?state=all&per_page=5&head=' + enc(owner + ':' + branch) + '&base=' + enc(target), null);
        assertOk(res, 'Reading pull requests');
        List<Object> prs = (List<Object>) parse(res);
        if (prs.isEmpty()) {
            return null;
        }
        Map<String, Object> p = (Map<String, Object>) prs[0];
        PullRequest pr = new PullRequest();
        pr.prNumber = Integer.valueOf(p.get('number'));
        pr.url = String.valueOf(p.get('html_url'));
        pr.state = p.get('merged_at') != null ? 'merged' : String.valueOf(p.get('state'));
        return pr;
    }

    /**
     * @description Build 65: the repository's branches (GET /branches, 100 a page, at most three pages). GitHub lists
     * names and last commits only; describeBranches adds when and who.
     * @param maxCount the most to list
     * @return the branches, by name
     */
    public override List<BranchInfo> listBranches(Integer maxCount) {
        List<BranchInfo> out = new List<BranchInfo>();
        for (Integer page = 1; page <= LIST_PAGES && out.size() < maxCount; page++) {
            HttpResponse res = send('GET', repo() + '/branches?per_page=' + PAGE_SIZE + '&page=' + page, null);
            assertOk(res, 'Listing branches');
            List<Object> rows = (List<Object>) parse(res);
            for (Object o : rows) {
                if (out.size() >= maxCount) {
                    break;
                }
                Map<String, Object> m = (Map<String, Object>) o;
                Map<String, Object> commit = m.get('commit') instanceof Map<String, Object> ? (Map<String, Object>) m.get('commit')
                    : new Map<String, Object>();
                BranchInfo b = new BranchInfo();
                b.name = RlySyncParse.text(m.get('name'));
                b.sha = RlySyncParse.text(commit.get('sha'));
                b.url = branchUrl(b.name);
                out.add(b);
            }
            if (rows.size() < PAGE_SIZE) {
                break;
            }
        }
        return out;
    }

    /**
     * @description Build 65: each branch's last commit time and author (GET /commits/{sha}, one call per branch).
     * @param branches the branches, a few dozen at most
     */
    public override void describeBranches(List<BranchInfo> branches) {
        for (BranchInfo b : branches) {
            if (String.isBlank(b.sha)) {
                continue;
            }
            HttpResponse res = send('GET', repo() + '/commits/' + enc(b.sha), null);
            if (res.getStatusCode() != 200) {
                continue; // the list still shows the branch, without when and who
            }
            Map<String, Object> body = (Map<String, Object>) parse(res);
            Map<String, Object> commit = body.get('commit') instanceof Map<String, Object> ? (Map<String, Object>) body.get('commit')
                : new Map<String, Object>();
            Map<String, Object> who = commit.get('author') instanceof Map<String, Object> ? (Map<String, Object>) commit.get('author')
                : new Map<String, Object>();
            b.author = RlySyncParse.text(who.get('name'));
            b.committedOn = RlyRunTime.toTime(who.get('date'));
        }
    }

    /**
     * @description Build 65: the open pull requests (GET /pulls?state=open, newest first, one page).
     * @param maxCount the most to read (100 at most)
     * @return the requests
     */
    public override List<OpenRequest> openRequests(Integer maxCount) {
        HttpResponse res = send('GET', repo() + '/pulls?state=open&sort=updated&direction=desc&per_page=' + Math.min(maxCount, PAGE_SIZE), null);
        assertOk(res, 'Reading pull requests');
        List<OpenRequest> out = new List<OpenRequest>();
        for (Object o : (List<Object>) parse(res)) {
            Map<String, Object> m = (Map<String, Object>) o;
            Map<String, Object> head = m.get('head') instanceof Map<String, Object> ? (Map<String, Object>) m.get('head') : new Map<String, Object>();
            Map<String, Object> base = m.get('base') instanceof Map<String, Object> ? (Map<String, Object>) m.get('base') : new Map<String, Object>();
            OpenRequest r = new OpenRequest();
            r.prNumber = RlySyncParse.toInt(m.get('number'));
            r.url = RlySyncParse.text(m.get('html_url'));
            r.source = RlySyncParse.text(head.get('ref'));
            r.target = RlySyncParse.text(base.get('ref'));
            out.add(r);
        }
        return out;
    }

    /**
     * @description Leaves a comment on a pull request.
     * @param prNumber the pull request number
     * @param comment the comment
     */
    public override void commentOnPullRequest(Integer prNumber, String comment) {
        assertOk(send('POST', repo() + '/issues/' + prNumber + '/comments', JSON.serialize(new Map<String, Object>{ 'body' => comment })),
            'Commenting on pull request #' + prNumber);
    }

    /**
     * @description Closes a pull request without merging it.
     * @param prNumber the pull request number
     */
    public override void closePullRequest(Integer prNumber) {
        assertOk(send('PATCH', repo() + '/pulls/' + prNumber, JSON.serialize(new Map<String, Object>{ 'state' => 'closed' })),
            'Closing pull request #' + prNumber);
    }

    /**
     * @description Reads a pull request (GET /pulls/{n}) or one of its lists, for example its changed files
     * (part /files?per_page=100&page=1).
     * @param prNumber the pull request number
     * @param part what follows /pulls/{n}: empty for the pull request itself
     * @return the parsed answer: a map for the pull request, a list for its files
     */
    public Object readPullRequest(Integer prNumber, String part) {
        HttpResponse res = send('GET', repo() + '/pulls/' + prNumber + part, null);
        assertOk(res, 'Reading pull request #' + prNumber);
        return parse(res);
    }

    /**
     * @description Opens a pull request from one branch into another.
     * @param head the branch with the changes
     * @param baseBranch the branch to merge into
     * @param message the title, then (after a line break) the description
     * @return the pull request's link
     */
    public override String openPullRequest(String head, String baseBranch, String message) {
        String text = message == null ? '' : message;
        HttpResponse res = send('POST', repo() + '/pulls', JSON.serialize(new Map<String, Object>{
            'head' => head, 'base' => baseBranch, 'title' => text.substringBefore('\n').trim(), 'body' => text.substringAfter('\n').trim() }));
        assertOk(res, 'Opening a pull request into ' + baseBranch);
        return (String) ((Map<String, Object>) parse(res)).get('html_url');
    }

    /**
     * @description The workflow file and the pipeline script.
     * @return the paths
     */
    public override List<String> pipelineFiles() {
        return new List<String>{ '.github/workflows/' + conn.Pipeline__c.trim(), 'scripts/release-relay.js' };
    }
}
