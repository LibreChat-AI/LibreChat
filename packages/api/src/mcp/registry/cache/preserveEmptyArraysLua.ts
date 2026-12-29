/**
 * Lua CJSON cannot distinguish decoded empty arrays from empty objects. These helpers protect
 * structural empty arrays with a collision-free string sentinel before decoding, then restore
 * them after encoding. The scanner skips JSON string contents, so literal `[]` text is unchanged.
 */
export const PRESERVE_EMPTY_ARRAYS_LUA = `
local function emptyArraySentinel(...)
  local prefix = '__librechat_empty_array_'
  local occupied = {}
  for index = 1, select('#', ...) do
    local input = select(index, ...)
    if input then
      -- Leave the trailing underscores unconsumed so neighboring markers can overlap.
      for suffix in string.gmatch(input, prefix .. '(%d+)') do
        occupied[suffix] = true
      end
    end
  end
  local nextSuffix = 0
  while occupied[tostring(nextSuffix)] do
    nextSuffix = nextSuffix + 1
  end
  return prefix .. tostring(nextSuffix) .. '__'
end

local function protectEmptyArrays(json, sentinel)
  -- Copy spans between substitutions, not one table entry per byte of a large payload.
  local output = {}
  local start = 1
  local index = 1
  while index <= #json do
    local token = string.find(json, '["%[]', index)
    if not token then break end
    index = token + 1
    if string.byte(json, token) == 34 then
      -- A quote ends the string only after an even number of backslashes.
      while true do
        local quote = string.find(json, '"', index, true)
        if not quote then return json end
        local before = quote - 1
        while string.byte(json, before) == 92 do before = before - 1 end
        index = quote + 1
        if (quote - before) % 2 == 1 then break end
      end
    else
      local _, close = string.find(json, '^%s*%]', index)
      if close then
        output[#output + 1] = string.sub(json, start, token - 1)
        output[#output + 1] = '"' .. sentinel .. '"'
        index = close + 1
        start = index
      end
    end
  end
  if start == 1 then return json end
  output[#output + 1] = string.sub(json, start)
  return table.concat(output)
end

local function restoreEmptyArrays(json, sentinel)
  local restored = string.gsub(json, '"' .. sentinel .. '"', '[]')
  return restored
end
`;
