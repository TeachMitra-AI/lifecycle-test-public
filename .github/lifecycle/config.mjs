// Everything a maintainer is likely to change lives in this file.
export default {
  org: 'TeachMitra-AI',
  taskRepo: 'lifecycle-test-tasks',
  codeRepo: 'lifecycle-test-public',
  projectNumber: 3,

  // The first entry is the primary reviewer.
  reviewers: ['rajeevkumar-nita', 'AbhinavAbhishek77', 'Anuj1510'],

  // Code-repo issues opened before this date may still be referenced by PRs.
  // Set it to the go-live date. Newer work must start in the task repo.
  legacyCutoff: '2027-01-01',

  statusCheck: 'Linked issue is approved',

  // Board "Status" option for each stage. Matching ignores case.
  statusNames: {
    'needs-review': 'Needs Review',
    approved: 'Approved',
    'in-progress': 'In progress',
    blocked: 'Blocked',
    'in-review': 'In Review',
    'ready-for-verification': 'Ready for Verification',
    'verification-failed': 'Verification Failed',
    done: 'Done',
  },
};
