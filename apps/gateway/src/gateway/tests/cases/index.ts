import type { TestCase } from "../types";
import { a1Health } from "./a1-health";
import { a2Handshake } from "./a2-handshake";
import { a3ToolsListed } from "./a3-tools-listed";
import { a4ThreeWay } from "./a4-three-way";
import { a5Analytics } from "./a5-analytics";
import { b1StoredToken } from "./b1-stored-token";
import { b2TwoAccounts } from "./b2-two-accounts";
import { c1SheetsRead } from "./c1-sheets-read";
import { c2GmailSearch } from "./c2-gmail-search";
import { c3CalendarRead } from "./c3-calendar-read";
import { c4DriveSearch } from "./c4-drive-search";
import { c5DocsRead } from "./c5-docs-read";
import { c6SlidesRead } from "./c6-slides-read";
import { c7JiraSearch } from "./c7-jira-search";
import { c8ConfluenceSearch } from "./c8-confluence-search";
import { c9ContactsList } from "./c9-contacts-list";
import { c10TasksList } from "./c10-tasks-list";
import { c12SheetsQuery } from "./c12-sheets-query";
import { c13SkillsSurface } from "./c13-skills-surface";
import { d1SheetsAppend } from "./d1-sheets-append";
import { d2SheetsUpdate } from "./d2-sheets-update";
import { d3GmailDraft } from "./d3-gmail-draft";
import { d4DocsRoundTrip } from "./d4-docs-roundtrip";
import { d5CalendarRoundTrip } from "./d5-calendar-roundtrip";
import { d6SlidesRoundTrip } from "./d6-slides-roundtrip";
import { d7SheetsTab } from "./d7-sheets-tab";
import { d9DriveRoundTrip } from "./d9-drive-roundtrip";
import { e1GmailLabel } from "./e1-gmail-label";
import { e3SheetsText } from "./e3-sheets-text";
import { e4SheetsCoercion } from "./e4-sheets-coercion";
import { c11JiraRoundTrip } from "./c11-jira-roundtrip";
import { d14SheetsFormat } from "./d14-sheets-format";
import { d15AttachmentBytes } from "./d15-attachment-bytes";
import { e2GmailFilters } from "./e2-gmail-filters";
import { e5Annotations } from "./e5-annotations";
import { e8ServedSchema } from "./e8-served-schema";
import { e9DocsPartial } from "./e9-docs-partial";
import { e10DocsReplace } from "./e10-docs-replace";
import { e11SheetsBadRange } from "./e11-sheets-bad-range";
import { e16BatchLabel } from "./e16-batch-label";
import { e17MultiRange } from "./e17-multi-range";
import { e18QueryUnknownTab } from "./e18-query-unknown-tab";
import { e19FindRowsQuery } from "./e19-find-rows-query";
import { e20DocsWriteContent } from "./e20-docs-write-content";
import { d10MailArrives } from "./d10-mail-arrives";
import { d11DraftSent } from "./d11-draft-sent";
import { d12ReplyThreads } from "./d12-reply-threads";
import { d13ForwardCarries } from "./d13-forward-carries";
import { e13SignatureApplied } from "./e13-signature-applied";
import { e14SignatureSuppressed } from "./e14-signature-suppressed";
import { e15DraftSignature } from "./e15-draft-signature";
import { f1ApprovalBoundary } from "./f1-approval-boundary";
import { f2UnapprovedScopes } from "./f2-unapproved-scopes";
import { f7NonOauthBearerRefused } from "./f7-non-oauth-bearer-refused";
import { g1ErrorShape } from "./g1-error-shape";
import { g2ArgumentRefusal } from "./g2-argument-refusal";
import { br1BrevoAccount } from "./br1-brevo-account";
import { br2BrevoContactsRead } from "./br2-brevo-contacts-read";
import { br3BrevoContactUpdate } from "./br3-brevo-contact-update";
import { br4BrevoListMembers } from "./br4-brevo-list-members";
import { br5BrevoDraftCampaign } from "./br5-brevo-draft-campaign";
import { br6BrevoReports } from "./br6-brevo-reports";
import { gw1ConnectedAccounts } from "./gw1-connected-accounts";
import { gw2ConnectTool } from "./gw2-connect-tool";
import { sh1SheetsCreate } from "./sh1-sheets-create";
import { sh2SheetsBatch } from "./sh2-sheets-batch";
import { sh3SheetsFormatTable } from "./sh3-sheets-format-table";
import { sh4SheetsRename } from "./sh4-sheets-rename";
import { sh5SheetsDelete } from "./sh5-sheets-delete";
import { sh6SheetsMetadata } from "./sh6-sheets-metadata";
import { sh7SheetsCopyTab } from "./sh7-sheets-copy-tab";
import { gm1GmailUpdateLabel } from "./gm1-gmail-update-label";
import { gm2GmailList } from "./gm2-gmail-list";
import { gm3GmailMarkRead } from "./gm3-gmail-mark-read";
import { gm4GmailMarkReadDefault } from "./gm4-gmail-mark-read-default";
import { gm5GmailListDrafts } from "./gm5-gmail-list-drafts";
import { gm6GmailTrashUntrash } from "./gm6-gmail-trash-untrash";
import { gm7GmailGetAttachment } from "./gm7-gmail-get-attachment";
import { gm8GmailSpam } from "./gm8-gmail-spam";
import { gm9GmailThread } from "./gm9-gmail-thread";
import { gm10GmailReadThread } from "./gm10-gmail-read-thread";
import { gm11GmailNotFound } from "./gm11-gmail-not-found";
import { gm12RawCallNamesTool } from "./gm12-raw-call-names-tool";
import { gm13GmailSearchPaging } from "./gm13-gmail-search-paging";
import { gm15GmailReadFormats } from "./gm15-gmail-read-formats";
import { gm16GmailReplyOverrides } from "./gm16-gmail-reply-overrides";
import { gm17GmailForwardSeveral } from "./gm17-gmail-forward-several";
import { gm18GmailSendIntoThread } from "./gm18-gmail-send-into-thread";
import { gm19GmailReplyDraft } from "./gm19-gmail-reply-draft";
import { gm20GmailMergeDraft } from "./gm20-gmail-merge-draft";
import { gm23GmailBcc } from "./gm23-gmail-bcc";
import { gm21GmailThreadSpam } from "./gm21-gmail-thread-spam";
import { gm22GmailLabelColor } from "./gm22-gmail-label-color";
import { gm24GmailGetDraft } from "./gm24-gmail-get-draft";
import { nf1DriveNotFound } from "./nf1-drive-not-found";
import { nf2DocsNotFound } from "./nf2-docs-not-found";
import { nf3SheetsNotFound } from "./nf3-sheets-not-found";
import { nf4SlidesNotFound } from "./nf4-slides-not-found";
import { nf5CalendarNotFound } from "./nf5-calendar-not-found";
import { nf6ContactsNotFound } from "./nf6-contacts-not-found";
import { nf7TasksNotFound } from "./nf7-tasks-not-found";
import { dr1DriveFolder } from "./dr1-drive-folder";
import { dr2DriveRead } from "./dr2-drive-read";
import { dr3DriveGetFile } from "./dr3-drive-get-file";
import { dr4DriveMoveTrash } from "./dr4-drive-move-trash";
import { dr7OfficeConvert } from "./dr7-office-convert";
import { dr8XlsxCoverage } from "./dr8-xlsx-coverage";
import { dr9PdfUnreadable } from "./dr9-pdf-unreadable";
import { dr10DriveSearchCut } from "./dr10-drive-search-cut";
import { dr11DriveSearchAccount } from "./dr11-drive-search-account";
import { dr12WorkbookBudget } from "./dr12-workbook-budget";
import { dr13WorkbookTabs } from "./dr13-workbook-tabs";
import { dr14DeleteNeedsTrash } from "./dr14-delete-needs-trash";
import { dr15DeleteNeedsName } from "./dr15-delete-needs-name";
import { dr16DeleteForGood } from "./dr16-delete-for-good";
import { dr17DeleteFolderForGood } from "./dr17-delete-folder-for-good";
import { dc1DocsCoverage } from "./dc1-docs-coverage";
import { dc2DocsTabs } from "./dc2-docs-tabs";
import { dc3DocsSections } from "./dc3-docs-sections";
import { dc4DocsBudget } from "./dc4-docs-budget";
import { s1SlidesContent } from "./s1-slides-content";
import { s2SlidesRange } from "./s2-slides-range";
import { dr5DriveShareRecent } from "./dr5-drive-share-recent";
import { dr6DriveCrossAccount } from "./dr6-drive-cross-account";
import { ca1CalendarGet } from "./ca1-calendar-get";
import { ca2CalendarUpdate } from "./ca2-calendar-update";
import { ca3CalendarFreebusy } from "./ca3-calendar-freebusy";
import { ca4CalendarCalendarsSuggest } from "./ca4-calendar-calendars-suggest";
import { ca5CalendarRespond } from "./ca5-calendar-respond";
import { ca6CalendarAllDay } from "./ca6-calendar-all-day";
import { ca7CalendarWeekly } from "./ca7-calendar-weekly";
import { ca8CalendarAddAttendees } from "./ca8-calendar-add-attendees";
import { ca9CalendarMeetOptions } from "./ca9-calendar-meet-options";
import { ca10CalendarAttachments } from "./ca10-calendar-attachments";
import { ca11CalendarSuggestMinutes } from "./ca11-calendar-suggest-minutes";
import { ca12CalendarThisAndFollowing } from "./ca12-calendar-this-and-following";
import { jr1JiraFields } from "./jr1-jira-fields";
import { jr2JiraUsers } from "./jr2-jira-users";
import { jr3JiraUpdate } from "./jr3-jira-update";
import { jr4JiraComments } from "./jr4-jira-comments";
import { jr5JiraTransitions } from "./jr5-jira-transitions";
import { jr6JiraAttachment } from "./jr6-jira-attachment";
import { jr7JiraKeyRefused } from "./jr7-jira-key-refused";
import { jr8JiraAttachEmail } from "./jr8-jira-attach-email";
import { jr9JiraAttachMissingIssue } from "./jr9-jira-attach-missing-issue";
import { jr10JiraAttachEmailAttachment } from "./jr10-jira-attach-email-attachment";
import { jr11JiraWorklogs } from "./jr11-jira-worklogs";
import { jr12JiraLinks } from "./jr12-jira-links";
import { jr13JiraAttachDocPdf } from "./jr13-jira-attach-doc-pdf";
import { fd1DownloadLink } from "./fd1-download-link";
import { fd2DownloadLinkNotCarried } from "./fd2-download-link-not-carried";
import { fd3DownloadDriveFile } from "./fd3-download-drive-file";
import { fd4DownloadDocPdf } from "./fd4-download-doc-pdf";
import { fd5DriveReferenceRefusals } from "./fd5-drive-reference-refusals";
import { fd6ContentIntoDrive } from "./fd6-content-into-drive";
import { fd7ContentOntoJira } from "./fd7-content-onto-jira";
import { fd8ContentNotADownload } from "./fd8-content-not-a-download";
import { fd9ContentOversize } from "./fd9-content-oversize";
import { fd10ContentOnADraft } from "./fd10-content-on-a-draft";
import { fd11SendWithTwoReferences } from "./fd11-send-with-two-references";
import { fd12UploadIntoDrive } from "./fd12-upload-into-drive";
import { fd13UploadOntoJira } from "./fd13-upload-onto-jira";
import { fd14UploadSecondUse } from "./fd14-upload-second-use";
import { fd15UploadLinkNotCarried } from "./fd15-upload-link-not-carried";
import { fd16UploadOversize } from "./fd16-upload-oversize";
import { fd17UploadOnADraft } from "./fd17-upload-on-a-draft";
import { fd18UploadPage } from "./fd18-upload-page";
import { tk1TasksLifecycle } from "./tk1-tasks-lifecycle";
import { co1ContactsLifecycle } from "./co1-contacts-lifecycle";
import { co2ContactsSearch } from "./co2-contacts-search";
import { co3ContactsDirectory } from "./co3-contacts-directory";
import { cf1ConfluencePage } from "./cf1-confluence-page";
import { cf2ConfluenceComments } from "./cf2-confluence-comments";
import { cf3ConfluenceList } from "./cf3-confluence-list";
import { cf4ConfluenceAttachment } from "./cf4-confluence-attachment";
import { cf5ConfluenceThreads } from "./cf5-confluence-threads";
import { sk1SkillsOwn } from "./sk1-skills-own";
import { sk2SkillsFork } from "./sk2-skills-fork";
import { r1FrontDoor } from "./r1-front-door";
import { r2AdminOnly } from "./r2-admin-only";
import { nt1NotionUsersMe } from "./nt1-notion-users-me";
import { nt2NotionGetPage } from "./nt2-notion-get-page";
import { nt3NotionSearch } from "./nt3-notion-search";
import { nt4NotionGetDatabase } from "./nt4-notion-get-database";
import { nt5NotionQuery } from "./nt5-notion-query";
import { nt6NotionComments } from "./nt6-notion-comments";
import { nt7NotionTwoWorkspaces } from "./nt7-notion-two-workspaces";
import { nt8NotionDuplicate } from "./nt8-notion-duplicate";
import { nt9NotionPageContent } from "./nt9-notion-page-content";
import { nt10NotionMove } from "./nt10-notion-move";
import { nt11NotionCommentLifecycle } from "./nt11-notion-comment-lifecycle";
import { nt12NotionDatabase } from "./nt12-notion-database";
import { nt13NotionRowProperties } from "./nt13-notion-row-properties";
import { nt14NotionView } from "./nt14-notion-view";
import { nt15NotionMeetingNotes } from "./nt15-notion-meeting-notes";
import { nt16NotionAttachFile } from "./nt16-notion-attach-file";
import { sl1SlackUsersLookup } from "./sl1-slack-users-lookup";
import { sl2SlackChannelsList } from "./sl2-slack-channels-list";
import { sl3SlackChannelHistory } from "./sl3-slack-channel-history";
import { sl4SlackMessagePost } from "./sl4-slack-message-post";
import { sl5SlackThreadRead } from "./sl5-slack-thread-read";
import { sl6SlackMessageUpdate } from "./sl6-slack-message-update";
import { sl7SlackReactionsAdd } from "./sl7-slack-reactions-add";
import { sl8SlackMessagesSearch } from "./sl8-slack-messages-search";
import { sl9SlackFilesList } from "./sl9-slack-files-list";
import { sl10SlackDmSend } from "./sl10-slack-dm-send";
import { ph1PostHogExecInfo } from "./ph1-posthog-exec-info";
import { ph2PostHogExecProject } from "./ph2-posthog-exec-project";
import { ph3PostHogExecSql } from "./ph3-posthog-exec-sql";

/**
 * Every registered case (SCRUM-303).
 *
 * Batch 4a: the eleven that need no fixture mapping, plus the two the runner
 * has that the sheet never could. Batch 4b: the read path, one case per
 * service. A case is added by writing its module here and listing it;
 * `registry.test.ts` asserts the list and the directory agree, so a file
 * nobody listed fails rather than silently not running.
 *
 * Batch 4c, part one: the write round trips. Every one of them creates
 * something and removes it again in the same run, and every removal is
 * VERIFIED by a read or a listing rather than assumed from a success
 * response. Three carry a deviation from their smoke row, ruled by HQ on
 * 2026-09-20 and stated in the case's own text so the tab can be brought
 * into line: D3's recipient, D4 and D6's containment, D5's delete check.
 *
 * C11 IS A ROUND TRIP WEARING A C NUMBER. It sits in the sheet's read
 * section and creates and deletes a real Jira issue, with a whole-board
 * baseline either side, so it is here in 4c rather than in the read batch.
 *
 * Batch 4d is the MAIL, and it is last for a reason: it is the only batch
 * whose failure mode reaches a person. Every send goes to the reader
 * mailbox, which we own and can read, carries the smoke prefix and this
 * run's stamp, and is trashed by `ctx.trashOwnMessage` — which refuses any
 * message whose subject does not carry that stamp. What a run cannot trash
 * it reports as residue rather than leaving silent.
 *
 * NINE ROWS ARE DELIBERATELY NOT PORTED AT ALL (E6, E7, E12, F3, F4, F5,
 * F6, G2, H1). They need a browser, a human judgement or a third-party
 * console, so they stay with the agent rather than becoming cases that
 * quietly assert less than their row says.
 *
 * The cases carry the smoke sheet's ids on purpose. A ported case that
 * renamed itself would break every reference in three years of run logs.
 */
export const CASES: TestCase[] = [
  a1Health,
  a2Handshake,
  a3ToolsListed,
  a4ThreeWay,
  a5Analytics,
  b1StoredToken,
  b2TwoAccounts,
  c1SheetsRead,
  c2GmailSearch,
  c3CalendarRead,
  c4DriveSearch,
  c5DocsRead,
  c6SlidesRead,
  c7JiraSearch,
  c8ConfluenceSearch,
  c9ContactsList,
  c10TasksList,
  c12SheetsQuery,
  c13SkillsSurface,
  d1SheetsAppend,
  d2SheetsUpdate,
  d3GmailDraft,
  d4DocsRoundTrip,
  d5CalendarRoundTrip,
  d6SlidesRoundTrip,
  d7SheetsTab,
  d9DriveRoundTrip,
  e1GmailLabel,
  e3SheetsText,
  e4SheetsCoercion,
  c11JiraRoundTrip,
  d14SheetsFormat,
  d15AttachmentBytes,
  e2GmailFilters,
  e5Annotations,
  e8ServedSchema,
  e9DocsPartial,
  e10DocsReplace,
  e11SheetsBadRange,
  e16BatchLabel,
  e17MultiRange,
  e18QueryUnknownTab,
  e19FindRowsQuery,
  e20DocsWriteContent,
  d10MailArrives,
  d11DraftSent,
  d12ReplyThreads,
  d13ForwardCarries,
  e13SignatureApplied,
  e14SignatureSuppressed,
  e15DraftSignature,
  f1ApprovalBoundary,
  f2UnapprovedScopes,
  f7NonOauthBearerRefused,
  g1ErrorShape,
  g2ArgumentRefusal,
  gw1ConnectedAccounts,
  br1BrevoAccount,
  br2BrevoContactsRead,
  br3BrevoContactUpdate,
  br4BrevoListMembers,
  br5BrevoDraftCampaign,
  br6BrevoReports,
  gw2ConnectTool,
  sh1SheetsCreate,
  sh2SheetsBatch,
  sh3SheetsFormatTable,
  sh4SheetsRename,
  sh5SheetsDelete,
  sh6SheetsMetadata,
  sh7SheetsCopyTab,
  gm1GmailUpdateLabel,
  gm2GmailList,
  gm3GmailMarkRead,
  gm4GmailMarkReadDefault,
  gm5GmailListDrafts,
  gm6GmailTrashUntrash,
  gm7GmailGetAttachment,
  gm8GmailSpam,
  gm9GmailThread,
  gm10GmailReadThread,
  gm11GmailNotFound,
  gm12RawCallNamesTool,
  gm13GmailSearchPaging,
  gm15GmailReadFormats,
  gm16GmailReplyOverrides,
  gm17GmailForwardSeveral,
  gm18GmailSendIntoThread,
  gm19GmailReplyDraft,
  gm20GmailMergeDraft,
  gm23GmailBcc,
  gm21GmailThreadSpam,
  gm22GmailLabelColor,
  gm24GmailGetDraft,
  nf1DriveNotFound,
  nf2DocsNotFound,
  nf3SheetsNotFound,
  nf4SlidesNotFound,
  nf5CalendarNotFound,
  nf6ContactsNotFound,
  nf7TasksNotFound,
  dr1DriveFolder,
  dr2DriveRead,
  dr3DriveGetFile,
  dr4DriveMoveTrash,
  dr7OfficeConvert,
  dr8XlsxCoverage,
  dr9PdfUnreadable,
  dr10DriveSearchCut,
  dr11DriveSearchAccount,
  dr12WorkbookBudget,
  dr13WorkbookTabs,
  dr14DeleteNeedsTrash,
  dr15DeleteNeedsName,
  dr16DeleteForGood,
  dr17DeleteFolderForGood,
  dc1DocsCoverage,
  dc2DocsTabs,
  dc3DocsSections,
  dc4DocsBudget,
  s1SlidesContent,
  s2SlidesRange,
  dr5DriveShareRecent,
  dr6DriveCrossAccount,
  ca1CalendarGet,
  ca2CalendarUpdate,
  ca3CalendarFreebusy,
  ca4CalendarCalendarsSuggest,
  ca5CalendarRespond,
  ca6CalendarAllDay,
  ca7CalendarWeekly,
  ca8CalendarAddAttendees,
  ca9CalendarMeetOptions,
  ca10CalendarAttachments,
  ca11CalendarSuggestMinutes,
  ca12CalendarThisAndFollowing,
  jr1JiraFields,
  jr2JiraUsers,
  jr3JiraUpdate,
  jr4JiraComments,
  jr5JiraTransitions,
  jr6JiraAttachment,
  jr7JiraKeyRefused,
  jr8JiraAttachEmail,
  jr9JiraAttachMissingIssue,
  jr10JiraAttachEmailAttachment,
  jr11JiraWorklogs,
  jr12JiraLinks,
  jr13JiraAttachDocPdf,
  fd1DownloadLink,
  fd2DownloadLinkNotCarried,
  fd3DownloadDriveFile,
  fd4DownloadDocPdf,
  fd5DriveReferenceRefusals,
  fd6ContentIntoDrive,
  fd7ContentOntoJira,
  fd8ContentNotADownload,
  fd9ContentOversize,
  fd10ContentOnADraft,
  fd11SendWithTwoReferences,
  fd12UploadIntoDrive,
  fd13UploadOntoJira,
  fd14UploadSecondUse,
  fd15UploadLinkNotCarried,
  fd16UploadOversize,
  fd17UploadOnADraft,
  fd18UploadPage,
  tk1TasksLifecycle,
  co1ContactsLifecycle,
  co2ContactsSearch,
  co3ContactsDirectory,
  cf1ConfluencePage,
  cf2ConfluenceComments,
  cf3ConfluenceList,
  cf4ConfluenceAttachment,
  cf5ConfluenceThreads,
  sk1SkillsOwn,
  sk2SkillsFork,
  nt1NotionUsersMe,
  nt2NotionGetPage,
  nt3NotionSearch,
  nt4NotionGetDatabase,
  nt5NotionQuery,
  nt6NotionComments,
  nt7NotionTwoWorkspaces,
  nt8NotionDuplicate,
  nt9NotionPageContent,
  nt10NotionMove,
  nt11NotionCommentLifecycle,
  nt12NotionDatabase,
  nt13NotionRowProperties,
  nt14NotionView,
  nt15NotionMeetingNotes,
  nt16NotionAttachFile,
  sl1SlackUsersLookup,
  sl2SlackChannelsList,
  sl3SlackChannelHistory,
  sl4SlackMessagePost,
  sl5SlackThreadRead,
  sl6SlackMessageUpdate,
  sl7SlackReactionsAdd,
  sl8SlackMessagesSearch,
  sl9SlackFilesList,
  sl10SlackDmSend,
  ph1PostHogExecInfo,
  ph2PostHogExecProject,
  ph3PostHogExecSql,
  r1FrontDoor,
  r2AdminOnly,
];
