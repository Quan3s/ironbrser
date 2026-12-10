'use strict';

const config = require('./config');

const API = 'https://api.github.com';

async function github(pathname, options = {}) {
  if (!config.githubToken) {
    throw new Error('GITHUB_TOKEN is required for gist payload storage');
  }

  const response = await fetch(API + pathname, {
    ...options,
    headers: {
      Authorization: `Bearer ${config.githubToken}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ironbrser',
      ...(options.headers || {})
    }
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`GitHub API ${response.status}: ${body.slice(0, 500)}`);
  }

  return response.status === 204 ? null : response.json();
}

async function createPayloadGist(id, files) {
  const body = {};
  for (const [name, content] of Object.entries(files)) body[name] = {content};

  const gist = await github('/gists', {
    method: 'POST',
    body: JSON.stringify({
      description: `ironbrser payload ${id}`,
      public: false,
      files: body
    })
  });

  return {gistId: gist.id, filenames: Object.keys(files)};
}

async function readPayloadGist(gistId, filename) {
  const gist = await github('/gists/' + gistId);
  const file = gist.files && gist.files[filename];

  if (!file) throw new Error('payload file not found in gist');

  // Large files are truncated in the JSON response. Fetch the raw file from
  // the server side with the same token; the client only ever sees
  // /api/payload/:id, never a gist URL.
  if (file.truncated && file.raw_url) {
    const response = await fetch(file.raw_url, {
      headers: {
        Authorization: `Bearer ${config.githubToken}`,
        'User-Agent': 'ironbrser'
      }
    });
    if (!response.ok) throw new Error('cannot fetch raw gist payload: ' + response.status);
    return response.text();
  }

  return file.content;
}

async function deletePayloadGist(gistId) {
  await github('/gists/' + gistId, {method: 'DELETE'});
}

module.exports = {createPayloadGist, readPayloadGist, deletePayloadGist};
