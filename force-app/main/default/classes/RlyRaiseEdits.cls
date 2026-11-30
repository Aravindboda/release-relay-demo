/**
 * @description Build 65 (demo request, Nov 30): files edited on Review before raising. Compare lets the developer change
 * the text a release brings (the developer org's side) before anything goes to Git: a merge conflict seen in Compare
 * can be settled there. The edits travel with the raise as RLY_Release__c.Raise_Edits__c, JSON [{path, content}] with
 * paths in source format below the source path, and are committed with the components as
 * .relay-inbox/<REL>-edits.json. The pipeline (version 39) puts each in place of the file the developer org gave, only
 * for files the release brings. The developer org itself is never changed. History records who edited which files.
 */
public with sharing class RlyRaiseEdits {

    /** @description The most files edited before one raise. */
    public static final Integer MAX_FILES = 20;
    /** @description The most characters Raise_Edits__c holds (every edited file, as JSON). */
    public static final Integer MAX_FIELD = 131072;

    private static final Set<String> TEXT_ENDINGS = new Set<String>{
        '.cls', '.trigger', '.page', '.component', '.js', '.html', '.css', '.cmp', '.app', '.evt', '.intf', '.design',
        '.auradoc', '.tokens', '.xml', '.svg', '.json', '.txt'
    };

    /** @description One edited file. */
    public class Edit {
        /** @description Its path below the source path, in source format (for example classes/AccountService.cls). */
        @AuraEnabled public String path;
        /** @description Its whole new text. */
        @AuraEnabled public String content;
    }

    /**
     * @description The edits a raise may carry, cleaned up; refuses unsafe paths, files that aren't text, repeats and
     * too much text.
     * @param edits the edits from the New Release page, or null
     * @return the edits to save (empty when none)
     */
    public static List<Edit> checked(List<Edit> edits) {
        List<Edit> out = new List<Edit>();
        if (edits == null || edits.isEmpty()) {
            return out;
        }
        if (edits.size() > MAX_FILES) {
            throw new RlyReleaseException('At most ' + MAX_FILES + ' files can be edited before raising.');
        }
        Set<String> seen = new Set<String>();
        for (Edit e : edits) {
            out.add(cleaned(e, seen));
        }
        if (toField(out).length() > MAX_FIELD) {
            throw new RlyReleaseException('The edited files are too long to carry with the release (' + MAX_FIELD
                + ' characters in all). Edit fewer files, or edit the large one after raising (Edit a file).');
        }
        return out;
    }

    /**
     * @description The value of Raise_Edits__c.
     * @param edits the checked edits
     * @return the JSON, or null when there are none
     */
    public static String toField(List<Edit> edits) {
        return edits == null || edits.isEmpty() ? null : JSON.serialize(edits);
    }

    /**
     * @description The edits in Raise_Edits__c.
     * @param value the field's value
     * @return the edits (empty when none or unreadable)
     */
    public static List<Edit> fromField(String value) {
        if (String.isBlank(value)) {
            return new List<Edit>();
        }
        try {
            return (List<Edit>) JSON.deserialize(value, List<Edit>.class);
        } catch (JSONException e) {
            return new List<Edit>();
        }
    }

    /**
     * @description The History line: who edited which files.
     * @param edits the checked edits
     * @return the line, or null when there are none
     */
    public static String logText(List<Edit> edits) {
        if (edits == null || edits.isEmpty()) {
            return null;
        }
        List<String> paths = new List<String>();
        for (Edit e : edits) {
            paths.add(e.path);
        }
        return 'Edited before raising by ' + UserInfo.getName() + ': ' + String.join(paths, ', ');
    }

    /**
     * @description The file's path on the release branch.
     * @param rel the release, with Name
     * @return .relay-inbox/<REL>-edits.json
     */
    public static String pathOf(RLY_Release__c rel) {
        return '.relay-inbox/' + rel.Name + '-edits.json';
    }

    /**
     * @description The file to commit with the components.
     * @param rel the release, with Id and Name
     * @param branch the release branch
     * @return the file, or null when nothing was edited before raising
     */
    public static RlyGitFile fileFor(RLY_Release__c rel, String branch) {
        List<Edit> edits = fromField(RlyReleaseStore.raiseEdits(rel.Id));
        if (edits.isEmpty()) {
            return null;
        }
        String body = JSON.serialize(new Map<String, Object>{ 'files' => edits }, true);
        return new RlyGitFile(pathOf(rel), branch).withContent(EncodingUtil.base64Encode(Blob.valueOf(body)), rel.Name + ': files edited before raising');
    }

    // One edit, its path trimmed; refuses an unsafe path, a file that isn't text, no text or a repeat.
    private static Edit cleaned(Edit e, Set<String> seen) {
        String p = e == null || e.path == null ? '' : e.path.trim();
        if (!isSafePath(p)) {
            throw new RlyReleaseException('Can\'t edit "' + p.left(200) + '" before raising: not a file path of this release.');
        }
        if (!isText(p)) {
            throw new RlyReleaseException('Only text files can be edited before raising: ' + p + '.');
        }
        if (e.content == null) {
            throw new RlyReleaseException('The edit of ' + p + ' has no text. Undo it or edit it again.');
        }
        if (!seen.add(p)) {
            throw new RlyReleaseException(p + ' is edited twice. Keep one edit.');
        }
        Edit c = new Edit();
        c.path = p;
        c.content = e.content;
        return c;
    }

    // A relative path: no leading slash, no backslash, no ".." part, no empty part, no control character.
    private static Boolean isSafePath(String p) {
        if (String.isBlank(p) || p.length() > 400 || p.startsWith('/') || p.contains('\\') || p.contains('//')) {
            return false;
        }
        for (String part : p.split('/')) {
            if (part == '..' || part == '.' || String.isBlank(part)) {
                return false;
            }
        }
        return !Pattern.matches('.*[\\x00-\\x1f].*', p);
    }

    private static Boolean isText(String p) {
        String lower = p.toLowerCase();
        for (String ending : TEXT_ENDINGS) {
            if (lower.endsWith(ending)) {
                return true;
            }
        }
        return false;
    }
}
