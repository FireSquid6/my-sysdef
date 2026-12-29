vim.api.nvim_create_autocmd("User", {
	pattern = "TSUpdate",
	callback = function()
		require("nvim-treesitter.parsers").blood = {
			install_info = {
				url = "https://github.com/anomalyco/tree-sitter-blood",
				-- queries/blood/highlights.scm must match this grammar; bump them together.
				revision = "53868306130cb4039580b2d12bf9d57684f93ab8",
			},
		}
	end,
})

vim.api.nvim_create_autocmd("FileType", {
	pattern = "blood",
	callback = function(args)
		if vim.treesitter.language.add("blood") then
			vim.treesitter.start(args.buf, "blood")
			return
		end

		require("nvim-treesitter").install({ "blood" }):await(vim.schedule_wrap(function(err, installed)
			if err or not installed then
				vim.notify("Blood parser install failed; see :TSLog", vim.log.levels.ERROR)
			elseif vim.api.nvim_buf_is_valid(args.buf) then
				vim.treesitter.start(args.buf, "blood")
			end
		end))
	end,
})
