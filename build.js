#!/usr/bin/env node

/**
 * Build script for nuvio-providers
 * 
 * Bundles each provider from src/<provider>/ into a single file at providers/<provider>.js
 * 
 * Usage:
 *   node build.js              # Build all providers
 *   node build.js vixsrc       # Build only vixsrc
 *   node build.js --watch      # Watch mode (requires nodemon)
 */

const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');

// Load .env file if present
function loadEnv() {
    const envPath = path.join(__dirname, '.env');
    if (!fs.existsSync(envPath)) return;
    try {
        const content = fs.readFileSync(envPath, 'utf8');
        for (const line of content.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;
            const eqIdx = trimmed.indexOf('=');
            if (eqIdx === -1) continue;
            const key = trimmed.slice(0, eqIdx).trim();
            let val = trimmed.slice(eqIdx + 1).trim();
            if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
                val = val.slice(1, -1);
            }
            if (process.env[key] === undefined) {
                process.env[key] = val;
            }
        }
    } catch (_) {}
}
loadEnv();

const srcDir = path.join(__dirname, 'src');
const outDir = path.join(__dirname, 'providers');

// Modules that the Nuvio app provides - don't bundle these
const EXTERNAL_MODULES = [
    'cheerio-without-node-native',
    'react-native-cheerio',
    'cheerio',
    'crypto-js',
    'axios'
];

// Get provider names from command line or discover all
function getProvidersToBuild() {
    const args = process.argv.slice(2).filter(arg => !arg.startsWith('-'));

    if (args.length > 0) {
        return args;
    }

    // Discover all provider folders in src/
    if (!fs.existsSync(srcDir)) {
        console.error('❌ src/ directory not found. Create provider folders in src/<provider>/');
        process.exit(1);
    }

    return fs.readdirSync(srcDir, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        // shared/ holds helpers bundled into each provider, it is not a provider itself
        .filter(name => fs.existsSync(path.join(srcDir, name, 'index.js')));
}

async function buildProvider(providerName) {
    const providerDir = path.join(srcDir, providerName);
    const entryPoint = path.join(providerDir, 'index.js');
    const outFile = path.join(outDir, `${providerName}.js`);

    if (!fs.existsSync(entryPoint)) {
        console.warn(`⚠️  Skipping ${providerName}: no src/${providerName}/index.js found`);
        return false;
    }

    try {
        const result = await esbuild.build({
            absWorkingDir: __dirname,
            entryPoints: [entryPoint],
            bundle: true,
            outfile: outFile,
            format: 'cjs',              // CommonJS for module.exports compatibility
            platform: 'neutral',        // Works in both browser and node-like environments
            target: 'es2016',           // Transpile async/await to generators for Hermes
            minify: false,              // Keep readable for debugging
            sourcemap: false,
            external: EXTERNAL_MODULES,
            banner: {
                // No timestamp: identical sources give byte-identical output, so a rebuild
                // no longer rewrites every providers/*.js (and its Nuvio sha256) for nothing.
                js: `/**\n * ${providerName} - Built from src/${providerName}/\n */`
            },
            define: {
                "__FLYSTREAM_COMPANION_URL__": '""'
            },
            logLevel: 'warning'
        });

        const stats = fs.statSync(outFile);
        const sizeKB = (stats.size / 1024).toFixed(1);
        console.log(`✅ ${providerName}.js (${sizeKB} KB)`);
        return true;
    } catch (err) {
        console.error(`❌ Failed to build ${providerName}:`, err.message);
        return false;
    }
}

// Transpile a single file in providers/ (for developers writing single-file providers with async)
async function transpileSingleFile(filename) {
    const inputPath = path.join(outDir, filename);

    if (!fs.existsSync(inputPath)) {
        console.warn(`⚠️  File not found: providers/${filename}`);
        return false;
    }

    // Read original file
    const originalContent = fs.readFileSync(inputPath, 'utf-8');

    // Check if it needs transpilation (has async/await)
    if (!originalContent.includes('async ') && !originalContent.includes('await ')) {
        console.log(`⏭️  ${filename} - no async/await, skipping`);
        return true;
    }

    try {
        const result = await esbuild.transform(originalContent, {
            loader: 'js',
            target: 'es2016',           // Transpile async/await to generators
            format: 'cjs'
        });

        // Write transpiled content back
        fs.writeFileSync(inputPath, result.code);

        const stats = fs.statSync(inputPath);
        const sizeKB = (stats.size / 1024).toFixed(1);
        console.log(`✅ ${filename} transpiled (${sizeKB} KB)`);
        return true;
    } catch (err) {
        console.error(`❌ Failed to transpile ${filename}:`, err.message);
        return false;
    }
}

async function main() {
    const args = process.argv.slice(2);

    // Handle --transpile flag for single-file providers
    if (args.includes('--transpile')) {
        const files = args.filter(a => a !== '--transpile' && !a.startsWith('-'));

        if (files.length === 0) {
            // Transpile all .js files in providers/ that aren't from src/
            const srcProviders = fs.existsSync(srcDir)
                ? fs.readdirSync(srcDir, { withFileTypes: true })
                    .filter(d => d.isDirectory())
                    .map(d => d.name + '.js')
                : [];

            const allProviderFiles = fs.readdirSync(outDir)
                .filter(f => f.endsWith('.js') && !srcProviders.includes(f));

            console.log(`\n🔄 Transpiling ${allProviderFiles.length} single-file provider(s)...\n`);

            for (const file of allProviderFiles) {
                await transpileSingleFile(file);
            }
        } else {
            console.log(`\n🔄 Transpiling ${files.length} file(s)...\n`);
            for (const file of files) {
                const filename = file.endsWith('.js') ? file : file + '.js';
                await transpileSingleFile(filename);
            }
        }
        return;
    }

    const providers = getProvidersToBuild();

    if (providers.length === 0) {
        console.log('No providers found in src/ directory.');
        console.log('Create a provider: mkdir -p src/myprovider && touch src/myprovider/index.js');
        return;
    }

    console.log(`\n📦 Building ${providers.length} provider(s)...\n`);

    // Ensure output directory exists
    if (!fs.existsSync(outDir)) {
        fs.mkdirSync(outDir, { recursive: true });
    }

    let success = 0;
    let failed = 0;

    for (const provider of providers) {
        const result = await buildProvider(provider);
        if (result) success++;
        else failed++;
    }

    console.log(`\n✨ Done! ${success} built, ${failed} skipped/failed\n`);
}

main().catch(err => {
    console.error('Build failed:', err);
    process.exit(1);
});

