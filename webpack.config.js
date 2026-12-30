import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import webpack from 'webpack';
import MiniCssExtractPlugin from 'mini-css-extract-plugin';
import TerserPlugin from 'terser-webpack-plugin';

const __dirname = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'));
// alpha 发布时由 CI 传 SCU_BUILD_VERSION 覆盖（带 -alpha.<sha> 后缀）；正式版直接用 manifest.version
const buildVersion = process.env.SCU_BUILD_VERSION || manifest.version;

export default {
    // 酒馆扩展脚本不支持 sourcemap 调试链路，产物直接进 dist，不留 .map
    devtool: false,
    entry: path.join(__dirname, 'src/index.ts'),
    output: {
        path: path.join(__dirname, 'dist/'),
        filename: 'index.js',
        // 产物是自执行脚本而非 ES module，兼容 TauriTavern 与 SillyTavern
        iife: true,
    },
    resolve: {
        extensions: ['.ts', '.js'],
    },
    module: {
        rules: [
            {
                test: /\.ts$/,
                use: 'ts-loader',
                exclude: /node_modules/,
            },
            {
                // CSS 单独抽成 dist/style.css，由 manifest.json 的 css 字段加载，
                // 避免 style-loader 往 <head> 注入全局样式
                test: /\.css$/,
                use: [MiniCssExtractPlugin.loader, 'css-loader'],
            },
            {
                test: /\.html$/,
                use: { loader: 'html-loader' },
            },
        ],
    },
    plugins: [
        new MiniCssExtractPlugin({ filename: 'style.css' }),
        new webpack.DefinePlugin({ __SCU_VERSION__: JSON.stringify(buildVersion) }),
    ],
    optimization: {
        minimizer: [
            new TerserPlugin({
                extractComments: false,
                terserOptions: {
                    format: {
                        comments: false,
                    },
                },
            }),
        ],
    },
};