local function start_server()
  local root = vim.fn.getcwd()
  if vim.fn.filereadable(root .. "/project.godot") == 0 then
    return
  end

  local socket = root .. "/.godot/nvim.sock"
  if vim.tbl_contains(vim.fn.serverlist(), socket) then
    return
  end

  vim.fn.mkdir(root .. "/.godot", "p")
  local ok, err = pcall(vim.fn.serverstart, socket)
  if not ok then
    vim.notify("Godot Neovim socket: " .. tostring(err), vim.log.levels.WARN)
  end
end

vim.api.nvim_create_autocmd("DirChanged", {
  group = vim.api.nvim_create_augroup("GodotServer", { clear = true }),
  callback = start_server,
})

start_server()
