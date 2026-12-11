cmake_minimum_required(VERSION 3.15)
project(driver_cardboard CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
# Static runtime so the DLL does not need the Visual C++ redistributable.
set(CMAKE_MSVC_RUNTIME_LIBRARY "MultiThreaded$<$<CONFIG:Debug>:Debug>")

add_library(driver_cardboard SHARED src/driver_main.cpp src/pose_receiver.h)
target_include_directories(driver_cardboard PRIVATE src third_party/openvr)
set_target_properties(driver_cardboard PROPERTIES PREFIX "")

if(WIN32)
  target_link_libraries(driver_cardboard PRIVATE ws2_32)
else()
  find_package(Threads REQUIRED)
  target_link_libraries(driver_cardboard PRIVATE Threads::Threads)
endif()

# Put the DLL where SteamVR expects it: cardboard/bin/win64/driver_cardboard.dll
if(WIN32)
  add_custom_command(TARGET driver_cardboard POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E make_directory "${CMAKE_SOURCE_DIR}/cardboard/bin/win64"
    COMMAND ${CMAKE_COMMAND} -E copy "$<TARGET_FILE:driver_cardboard>" "${CMAKE_SOURCE_DIR}/cardboard/bin/win64/"
    COMMENT "Copying driver_cardboard.dll into cardboard/bin/win64")
endif()
