-- nvim --clean --headless --cmd 'set rtp^=neovim' -l neovim/tests/blood-indent.lua
vim.cmd("filetype plugin indent on")
vim.cmd("setfiletype blood")

local expected = {
  "fn demo() {",
  "    if ready {",
  "        run()",
  "    }",
  "}",
}

vim.api.nvim_buf_set_lines(0, 0, -1, false, vim.tbl_map(vim.trim, expected))
vim.cmd("normal! gg=G")
assert(vim.deep_equal(vim.api.nvim_buf_get_lines(0, 0, -1, false), expected))

vim.api.nvim_buf_set_lines(0, 0, -1, false, { expected[1] })
vim.api.nvim_feedkeys("orun()\27", "ntx", false)
assert(vim.api.nvim_get_current_line() == "    run()")
