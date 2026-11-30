/**
 * @description The Pipeline Monitor tab (rlyPipelineMonitor), read only, for every Release Relay user. Both methods are
 * imperative (not cacheable: the page reads again every 10 s while a run is going and every 30 s otherwise) and read
 * only records the hub keeps (RLY_Pipeline_Run__c, posted by the Git pipeline, and the releases and orgs); nothing calls
 * Git from here.
 *   readBoard  the repository picker, the tiles, the route's lanes, the active branches and the first page of runs
 *   readOlder  the next page of older finished runs (Load older runs)
 *   readOtherBranches  build 65: the repository's branches no release is behind (Other branches). The one method here
 *              that calls Git, and only when someone presses Read.
 */
public with sharing class RlyRunMonitorController {

    /**
     * @description The board.
     * @param repository the repository picked (blank: the first Git connection's)
     * @return the board
     */
    @AuraEnabled
    public static RlyRunMonitorViews.Board readBoard(String repository) {
        try {
            return RlyRunMonitorBoard.read(repository);
        } catch (QueryException e) {
            throw new AuraHandledException('The pipeline runs couldn\'t be read: ' + e.getMessage());
        }
    }

    /**
     * @description Build 65: the branches in a repository that weren't raised through Release Relay (Other branches).
     * @param repository the repository picked (blank: the active connection's)
     * @return the view; its error says why Git couldn't be read
     */
    @AuraEnabled
    public static RlyOtherBranches.View readOtherBranches(String repository) {
        RLY_Git_Connection__c conn = null;
        for (RLY_Git_Connection__c c : RlyGitConnections.connections()) {
            if (String.isNotBlank(repository) ? c.Repository__c == repository : c.Id == RlyGitConnections.activeId()) {
                conn = c;
            }
        }
        if (conn == null) {
            throw new AuraHandledException('No Git connection for ' + (String.isBlank(repository) ? 'this hub' : repository) + '.');
        }
        return RlyOtherBranches.read(conn);
    }

    /**
     * @description Finished runs older than the oldest one shown.
     * @param repository the repository picked
     * @param startedBefore the oldest shown run's start (ISO 8601)
     * @param idBefore the oldest shown run's record
     * @return the page
     */
    @AuraEnabled
    public static RlyRunMonitorViews.OlderPage readOlder(String repository, String startedBefore, Id idBefore) {
        Datetime cursor = RlyRunMonitorInput.moment(startedBefore);
        if (cursor == null) {
            throw new AuraHandledException('Pick up from the oldest run shown: its start time is missing.');
        }
        return RlyRunMonitorBoard.older(repository, cursor, idBefore);
    }
}
