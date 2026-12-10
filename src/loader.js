'use strict';

function escapeLuaString(value) {
  const bytes = Buffer.from(value, 'latin1');
  let out = '"';

  for (const byte of bytes) {
    const ch = String.fromCharCode(byte);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (byte < 32 || byte > 126) out += '\\' + String(byte).padStart(3, '0');
    else out += ch;
  }

  return out + '"';
}

/**
 * Builds the Lua loader shipped to the client. Only the first half of the
 * obfuscated VM is embedded; the rest is fetched from the server at runtime,
 * so an offline dump of the loader is not enough to run or analyse the script.
 */
function buildLoader({head, buildId, accessToken, baseUrl}) {
  const url = `${baseUrl}/api/payload/${buildId}?token=${accessToken}`;

  return `-- IronBrew3 server loader
local head = ${escapeLuaString(head)}
local url = ${escapeLuaString(url)}
local http
if game and game.HttpGet then
  http = function(u) return game:HttpGet(u) end
elseif request then
  http = request
elseif http_request then
  http = http_request
elseif HttpGet then
  http = HttpGet
elseif syn and syn.request then
  http = function(u) return syn.request({Url = u, Method = "GET"}).Body end
else
  error("no HTTP function available")
end
local tail = http(url)
if type(tail) ~= "string" or #tail == 0 then error("empty payload") end
local code = head .. tail
local compile = loadstring or load
local chunk, err = compile(code)
if not chunk then error("payload error: " .. tostring(err)) end
return chunk()
`;
}

module.exports = {buildLoader, escapeLuaString};
