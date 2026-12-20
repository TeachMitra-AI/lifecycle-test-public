// Minimal GitHub REST + GraphQL client. No npm dependencies.
// With dryRun, every write is logged instead of sent.

export function createClient({ token, owner, repo, config, dryRun = false, fetchImpl = fetch, log = console.log }) {
  const base = `https://api.github.com/repos/${owner}/${repo}`;
  const headers = {
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'issue-lifecycle',
  };

  async function rest(method, path, body, { allow404 = false } = {}) {
    if (dryRun && method !== 'GET') {
      log(`[dry-run] ${method} ${path}`);
      return null;
    }
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 && allow404) return null;
    if (!res.ok) throw new Error(`GitHub ${method} ${path} failed with ${res.status}`);
    return res.status === 204 ? true : res.json();
  }

  async function paginate(path) {
    const all = [];
    for (let page = 1; ; page += 1) {
      const items = await rest('GET', `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`, null, { allow404: true });
      if (!items) return all;
      all.push(...items);
      if (items.length < 100) return all;
    }
  }

  async function graphql(query, variables) {
    if (dryRun && /^\s*mutation/.test(query)) {
      log(`[dry-run] mutation ${/\{\s*(\w+)/.exec(query)[1]}`);
      return {};
    }
    const res = await fetchImpl('https://api.github.com/graphql', {
      method: 'POST',
      headers,
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json();
    if (!res.ok || json.errors) throw new Error(`GraphQL failed: ${json.errors?.map((e) => e.message).join('; ') || res.status}`);
    return json.data;
  }

  let board;
  async function loadBoard() {
    if (board) return board;
    const data = await graphql(
      `query($org:String!,$number:Int!){organization(login:$org){projectV2(number:$number){id
        field(name:"Status"){... on ProjectV2SingleSelectField{id options{id name}}}}}}`,
      { org: config.org, number: config.projectNumber },
    );
    const found = data.organization.projectV2;
    board = { id: found.id, fieldId: found.field.id, options: found.field.options };
    return board;
  }

  async function boardItem(issue) {
    const data = await graphql(
      `query($id:ID!){node(id:$id){... on Issue{projectItems(first:20){nodes{id project{id}
        fieldValueByName(name:"Status"){... on ProjectV2ItemFieldSingleSelectValue{name}}}}}}}`,
      { id: issue.node_id },
    );
    const { id } = await loadBoard();
    return data.node.projectItems.nodes.find((node) => node.project.id === id);
  }

  return {
    getIssue: (number) => rest('GET', `/issues/${number}`, null, { allow404: true }),
    listComments: (number) => paginate(`/issues/${number}/comments`),
    listOpenIssues: async () => (await paginate('/issues?state=open')).filter((i) => !i.pull_request),
    getPr: (number) => rest('GET', `/pulls/${number}`, null, { allow404: true }),
    setCommitStatus: (sha, state, description) =>
      rest('POST', `/statuses/${sha}`, { state, context: config.statusCheck, description: description.slice(0, 140) }),
    listPrCommits: (number) => paginate(`/pulls/${number}/commits`),
    comment: (number, body) => rest('POST', `/issues/${number}/comments`, { body }),
    updateComment: (id, body) => rest('PATCH', `/issues/comments/${id}`, { body }),
    react: (id, content) => rest('POST', `/issues/comments/${id}/reactions`, { content }),
    addLabels: (number, labels) => rest('POST', `/issues/${number}/labels`, { labels }),
    removeLabel: (number, name) => rest('DELETE', `/issues/${number}/labels/${encodeURIComponent(name)}`, null, { allow404: true }),
    updateIssue: (number, patch) => rest('PATCH', `/issues/${number}`, patch),
    canBeAssigned: async (login) => Boolean(await rest('GET', `/assignees/${encodeURIComponent(login)}`, null, { allow404: true })),

    async getStatus(issue) {
      return (await boardItem(issue))?.fieldValueByName?.name ?? null;
    },

    // stage = null removes the issue from the board.
    async setStatus(issue, stage) {
      const { id: projectId, fieldId, options } = await loadBoard();
      let option;
      if (stage) {
        const wanted = config.statusNames[stage];
        option = options.find((o) => o.name.toLowerCase() === wanted.toLowerCase());
        if (!option) throw new Error(`The board has no Status option named "${wanted}"`);
      }
      let item = await boardItem(issue);
      if (!stage) {
        if (item) {
          await graphql(
            'mutation($p:ID!,$i:ID!){deleteProjectV2Item(input:{projectId:$p,itemId:$i}){deletedItemId}}',
            { p: projectId, i: item.id },
          );
        }
        return;
      }
      if (item?.fieldValueByName?.name === option.name) return;
      if (!item) {
        const added = await graphql(
          'mutation($p:ID!,$c:ID!){addProjectV2ItemById(input:{projectId:$p,contentId:$c}){item{id}}}',
          { p: projectId, c: issue.node_id },
        );
        item = added.addProjectV2ItemById?.item ?? { id: 'dry-run' };
      }
      await graphql(
        `mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){updateProjectV2ItemFieldValue(input:{projectId:$p,itemId:$i,fieldId:$f,
          value:{singleSelectOptionId:$o}}){projectV2Item{id}}}`,
        { p: projectId, i: item.id, f: fieldId, o: option.id },
      );
    },
  };
}
