-- Run from the checkout: nvim --headless -u NONE -l neovim/tests/godot.lua
local config = vim.fn.getcwd() .. "/neovim"
vim.opt.runtimepath:prepend(config)
local original_cwd = vim.fn.getcwd()
local temp = vim.fn.tempname()
vim.fn.mkdir(temp, "p")

local ok, err = xpcall(function()
  vim.cmd.cd(temp)
  local servers = vim.fn.serverlist()
  require("godot")
  assert(vim.deep_equal(servers, vim.fn.serverlist()), "Non-project must not start a socket")

  local project = temp .. "/project with spaces"
  vim.fn.mkdir(project, "p")
  vim.fn.writefile({ "config_version=5" }, project .. "/project.godot")
  vim.cmd.cd(project)
  local socket = project .. "/.godot/nvim.sock"
  assert(vim.tbl_contains(vim.fn.serverlist(), socket), "Directory change must start a socket")
  assert(vim.uv.fs_stat(socket).type == "socket")

  local count = #vim.fn.serverlist()
  package.loaded.godot = nil
  require("godot")
  assert(#vim.fn.serverlist() == count, "Startup must reuse its existing socket")

  vim.cmd.cd(temp)
  assert(#vim.fn.serverlist() == count, "Leaving the project must not start another socket")

  for _, plugin in ipairs({ "nvim-lspconfig", "nvim-cmp", "cmp-nvim-lsp" }) do
    vim.opt.runtimepath:append(vim.fn.stdpath("data") .. "/lazy/" .. plugin)
  end
  require("lsp")
  local lsp = vim.lsp.config.gdscript
  assert(vim.deep_equal(lsp.root_markers, { "project.godot" }))
  assert(lsp.root_dir == nil, "Do not use the legacy root_dir callback")
  assert(type(lsp.cmd) == "function", "GDScript must use the bundled TCP transport")
  assert(lsp.capabilities.textDocument.completion.completionItem.snippetSupport)
end, debug.traceback)

for _, socket in ipairs(vim.fn.serverlist()) do
  if vim.startswith(socket, temp .. "/") then
    vim.fn.serverstop(socket)
  end
end
vim.cmd.cd(original_cwd)
vim.fn.delete(temp, "rf")
assert(ok, err)
print("Godot socket and LSP configuration checks passed")
