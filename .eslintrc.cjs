// eslint-disable-next-line no-undef
module.exports = {
    extends: ["eslint:recommended", "plugin:@typescript-eslint/recommended"],
    parser: "@typescript-eslint/parser",
    plugins: ["@typescript-eslint", "simple-import-sort", "import"],
    root: true,
    "rules": {
        "no-unused-vars": "off",
        "@typescript-eslint/no-unused-vars": "warn",        
        "quotes": ["warn", "double"],
        "brace-style": ["warn", "allman", { "allowSingleLine": false }],
        "simple-import-sort/exports": "warn",
        "import/first": "warn",
        "import/newline-after-import": "warn",
        "import/no-duplicates": "error",
        "simple-import-sort/imports": [
            "warn",
            {
                "groups": [
                    ["^react", "^@?\\w"],
                    ["^(@|components)(/.*|$)"],
                    ["^\\u0000"],
                    ["^\\.\\.(?!/?$)", "^\\.\\./?$"],
                    ["^\\./(?=.*/)(?!/?$)", "^\\.(?!/?$)", "^\\./?$"],
                    ["^.+\\.?(css)$"]
                ]
            }
        ]
    }
}