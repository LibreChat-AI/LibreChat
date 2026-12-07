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
  local output = {}
  local inString = false
  local escaped = false
  local index = 1
  while index <= #json do
    local character = string.sub(json, index, index)
    if inString then
      table.insert(output, character)
      if escaped then
        escaped = false
      elseif string.byte(character) == 92 then
        escaped = true
      elseif character == '"' then
        inString = false
      end
      index = index + 1
    elseif character == '"' then
      inString = true
      table.insert(output, character)
      index = index + 1
    elseif character == '[' then
      local closeIndex = index + 1
      while closeIndex <= #json do
        local candidate = string.sub(json, closeIndex, closeIndex)
        if not string.find(' \\t\\r\\n', candidate, 1, true) then break end
        closeIndex = closeIndex + 1
      end
      if string.sub(json, closeIndex, closeIndex) == ']' then
        table.insert(output, '"' .. sentinel .. '"')
        index = closeIndex + 1
      else
        table.insert(output, character)
        index = index + 1
      end
    else
      table.insert(output, character)
      index = index + 1
    end
  end
  return table.concat(output)
end

local function restoreEmptyArrays(json, sentinel)
  local restored = string.gsub(json, '"' .. sentinel .. '"', '[]')
  return restored
end
`;
