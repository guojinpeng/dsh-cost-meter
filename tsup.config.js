/** Host packages are provided by the running DSH; never bundle them. */
export default {
	entry: ['src/index.js', 'src/client.js'],
	format: 'esm',
	outDir: 'dist',
	clean: true,
	splitting: false,
	loader: { '.css': 'text' },
	external: [/^@deepseek-ai\//],
};
