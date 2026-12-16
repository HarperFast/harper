{
	# harper.node, Harper's native code. Its uWS part mirrors uWebSockets.js's build.c for the plain-HTTP
	# build: uSockets over Node's own libuv loop, userspace remote address, and the PROXY protocol (framed by
	# deps/patches, opt-in per app). No TLS, QUIC or compression libraries are linked.
	'target_defaults': {
		# Node's Windows release builds use PGO, and common.gypi would point every addon at their
		# profile; it applies that inside target_defaults, so a target's own variables come too late.
		'variables': {
			'enable_pgo_generate': 'false',
			'enable_pgo_use': 'false',
		},
		'default_configuration': 'Release',
		'configurations': {
			'Release': {
				'cflags': ['-O3', '-flto'],
				'cflags_cc': ['-O3', '-flto'],
				'ldflags': ['-flto', '-O3'],
				'xcode_settings': {
					'GCC_OPTIMIZATION_LEVEL': '3',
					'LLVM_LTO': 'YES',
				},
				'msvs_settings': {
					'VCCLCompilerTool': {
						'Optimization': 2,
					},
				},
			},
		},
	},
	'targets': [
		{
			'target_name': 'harper',
			'sources': [
				'src/addon.cpp',
				'src/compaction/binding.cpp',
				'src/compaction/record_filter.cpp',
				'src/uws/binding.cpp',
				'src/uws/sockets.c',
				'deps/uWebSockets/uSockets/src/bsd.c',
				'deps/uWebSockets/uSockets/src/context.c',
				'deps/uWebSockets/uSockets/src/loop.c',
				'deps/uWebSockets/uSockets/src/socket.c',
				'deps/uWebSockets/uSockets/src/udp.c',
				'deps/uWebSockets/uSockets/src/quic.c',
				'deps/uWebSockets/uSockets/src/eventing/epoll_kqueue.c',
				'deps/uWebSockets/uSockets/src/eventing/gcd.c',
				'deps/uWebSockets/uSockets/src/eventing/libuv.c',
			],
			'include_dirs': ['deps/uWebSockets/src', 'deps/uWebSockets/uSockets/src'],
			'defines': [
				'LIBUS_USE_LIBUV',
				'LIBUS_NO_SSL',
				'UWS_NO_ZLIB',
				'UWS_REMOTE_ADDRESS_USERSPACE',
				'UWS_WITH_PROXY',
			],
			'cflags_cc!': ['-fno-exceptions', '-fno-rtti', '-std=gnu++17', '-std=gnu++20'],
			'cflags_cc': ['-std=c++20', '-fexceptions'],
			'xcode_settings': {
				'CLANG_CXX_LANGUAGE_STANDARD': 'c++20',
				'CLANG_CXX_LIBRARY': 'libc++',
				'GCC_ENABLE_CPP_EXCEPTIONS': 'YES',
				'MACOSX_DEPLOYMENT_TARGET': '12.0',
			},
			'conditions': [
				[
					'OS=="linux"',
					{
						# One binary per architecture and libc for every distribution: no shared libstdc++. The
						# binary exports only Node-API's entry points, or the process's own libstdc++ would bind
						# in place of the static copy.
						'ldflags': [
							'-static-libstdc++',
							'-static-libgcc',
							'-Wl,--version-script=<(module_root_dir)/src/exports.map',
							'-s',
						],
						# glibc before 2.34 keeps dladdr and dlopen, which the compaction part pins itself with, in libdl
						'libraries': ['-ldl'],
					},
				],
				[
					'OS=="win"',
					{
						# uWebSockets.js builds Windows with clang; MSVC's cl.exe is not a supported compiler
						# for uWebSockets.
						'msbuild_toolset': 'ClangCL',
						'defines': ['WIN32_LEAN_AND_MEAN', 'NOMINMAX'],
						'msvs_settings': {
							'VCCLCompilerTool': {
								'AdditionalOptions': ['/std:c++20', '/EHsc'],
								'RuntimeLibrary': 0,
							},
						},
					},
				],
			],
		},
	],
}
