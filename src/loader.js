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
 * Builds the Lua loader shipped to the client. The loader contains only the
 * head of the obfuscated VM; the remaining chunks are fetched one by one from
 * the server using a chain of server-derived tokens, with an optional
 * proof-of-work per chunk. An offline dump of the loader is not enough.
 */
function buildLoader({head, buildId, baseUrl, initialToken, powBits}) {
  return `-- IronBrew3 server loader
local head = ${escapeLuaString(head)}
local base = ${escapeLuaString(baseUrl)}
local id = ${escapeLuaString(buildId)}
local token = ${escapeLuaString(initialToken)}

local function checksum(s)
  local a, b = 1, 0
  for i = 1, #s do
    a = (a + string.byte(s, i)) % 65521
    b = (b + a) % 65521
  end
  return b * 65536 + a
end

local function powHash(s)
  local h = 0
  for i = 1, #s do h = (h * 131 + string.byte(s, i)) % 2147483648 end
  return h
end

local function solve(token)
  if ${powBits} <= 0 then return 0 end
  local mod = 2 ^ ${powBits}
  local nonce = 0
  while powHash(token .. ":" .. nonce) % mod ~= 0 do nonce = nonce + 1 end
  return nonce
end

local compile = loadstring or load
if debug and debug.getinfo then
  local info = debug.getinfo(compile, "S")
  if info and info.what ~= "C" then error("bad environment") end
  if debug.gethook and debug.gethook() then error("bad environment") end

  local guarded = {pcall, error, getfenv, setfenv, string.dump}
  for i = 1, #guarded do
    if guarded[i] then
      local g = debug.getinfo(guarded[i], "S")
      if g and g.what ~= "C" then error("bad environment") end
    end
  end
end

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

local h = checksum(head)
local parts = {head}

while true do
  local nonce = solve(token)
  local url = base .. "/api/payload/" .. id .. "?token=" .. token .. "&h=" .. h .. "&n=" .. nonce
  local body = http(url)
  local nextToken, done, chunk = string.match(body, "^([^\\n]*)\\n([01])\\n(.*)$")
  if not nextToken then error("bad payload response") end
  parts[#parts + 1] = chunk
  if done == "1" then break end
  token = nextToken
end

local code = table.concat(parts)
local chunk, err = compile(code)
if not chunk then error("payload error: " .. tostring(err)) end
return chunk()
`;
}

module.exports = {buildLoader, escapeLuaString};
